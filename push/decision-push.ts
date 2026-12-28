// 事后诸葛亮 · 推送通知（Supabase Edge Function：decision-push）
// 每小时由 pg_cron 叫一次：复盘到期、条件式决定的检查日、决定日期，早上 9 点到晚上 9 点之间提醒。
// 推送钥匙跟钱簿共用（moneybook_push_keys），同一个 Supabase 项目。
import webpush from "npm:web-push@3.6.7";
import { createClient } from "npm:@supabase/supabase-js@2.50.5";

const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-cron-secret", "Access-Control-Allow-Methods": "GET, POST, OPTIONS" };
const out = (o: unknown, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { ...cors, "Content-Type": "application/json" } });

async function keys() {
  const { data, error } = await sb.from("moneybook_push_keys").select("*").eq("id", 1).maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) throw new Error("还没跑 decision_push.sql");
  let row = data;
  if (!row.public_key) {
    const k = webpush.generateVAPIDKeys();
    await sb.from("moneybook_push_keys").update({ public_key: k.publicKey, private_key: k.privateKey }).eq("id", 1);
    row = { ...row, public_key: k.publicKey, private_key: k.privateKey };
  }
  webpush.setVapidDetails("mailto:decisionmaker@users.noreply.github.com", row.public_key, row.private_key);
  return row;
}

async function sendTo(uid: string, msg: Record<string, unknown>) {
  const { data: subs } = await sb.from("decision_push").select("*").eq("user_id", uid);
  let n = 0;
  for (const s of subs || []) {
    try {
      await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, JSON.stringify(msg), { TTL: 43200 });
      n++;
    } catch (e: any) {
      if (e?.statusCode === 404 || e?.statusCode === 410) await sb.from("decision_push").delete().eq("endpoint", s.endpoint);
    }
  }
  return n;
}

async function userOf(req: Request) {
  const t = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  if (!t) return null;
  const { data, error } = await sb.auth.getUser(t);
  return error || !data?.user ? null : data.user.id;
}

// ---------- dates, in the user's own time zone ----------
const pad = (n: number) => String(n).padStart(2, "0");
const dayOf = (ms: number, tz: number) => { const d = new Date(ms + tz * 60000); return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`; };
const dayNum = (s: string) => Math.floor(Date.parse(s.slice(0, 10) + "T00:00:00Z") / 864e5);

type Note = { key: string; title: string; body: string; url: string };

function notesFor(d: any, today: string, tz: number): Note[] {
  const out: Note[] = [];
  const url = `./#d-${d.id}`;
  const t = String(d.title || "一个决定");
  if (d.status === "decided") {
    for (const r of d.reviews || []) {
      if (r.done || !r.due) continue;
      const late = dayNum(today) - dayNum(dayOf(Date.parse(r.due), tz));
      if (late < 0) continue;
      const n = Math.floor(late / 3);
      if (n > 3) continue; // 到期当天、第 3、6、9 天各叫一次
      out.push({ key: `rv:${d.id}:${r.key}:${n}`, title: "该复盘了", body: `「${t}」${r.label || ""}的复盘到了${late ? `，已经拖了 ${late} 天` : ""}。当时的你怎么想的？`, url });
    }
  } else if (d.status === "ruled" && d.final && d.final.rule) {
    const rule = d.final.rule, checks = d.checks || {};
    let trig: string | null = null;
    for (const o of d.options || []) {
      const c = rule.conds && rule.conds[o.id];
      if (!c || !c.items || !c.items.length) continue;
      const done = c.items.filter((it: any) => checks[it.id]).length;
      if (c.rule === "any" ? done > 0 : done === c.items.length) { trig = o.name; break; }
    }
    if (trig) out.push({ key: `trig:${d.id}:${trig}`, title: "时机到了", body: `「${t}」的条件达到了：选「${trig}」。进去确认最终决定。`, url });
    else if (rule.checkBy) {
      const diff = dayNum(today) - dayNum(rule.checkBy);
      if (diff === -1) out.push({ key: `chk:${d.id}:-1`, title: "明天要检查条件", body: `「${t}」明天就是检查日期了，条件达到了没？`, url });
      else if (diff >= 0 && Math.floor(diff / 3) <= 3) out.push({ key: `chk:${d.id}:${Math.floor(diff / 3)}`, title: "到检查日期了", body: `「${t}」${diff ? `已经过了检查日期 ${diff} 天` : "今天是检查日期"}。条件没达到就照规则走默认选项。`, url });
    }
  } else if (d.decideBy) {
    const diff = dayNum(today) - dayNum(d.decideBy);
    if (diff === -1) out.push({ key: `dby:${d.id}:-1`, title: "明天要决定", body: `「${t}」明天就要决定了。想法存好了吗？`, url });
    else if (diff >= 0 && Math.floor(diff / 3) <= 2) out.push({ key: `dby:${d.id}:${Math.floor(diff / 3)}`, title: diff ? "过了决定日期" : "今天要决定", body: `「${t}」${diff ? `已经过了决定日期 ${diff} 天，还在拖？` : "今天就是决定日期。"}`, url });
  }
  return out;
}

async function runCron() {
  const { data: subs, error } = await sb.from("decision_push").select("user_id,tz");
  if (error) throw new Error(error.message);
  const tzOf = new Map<string, number>();
  for (const s of subs || []) tzOf.set(s.user_id, typeof s.tz === "number" ? s.tz : 480);
  let sent = 0;
  for (const [uid, tz] of tzOf) {
    const hour = new Date(Date.now() + tz * 60000).getUTCHours();
    if (hour < 9 || hour > 21) continue;
    const today = dayOf(Date.now(), tz);
    const { data: rows, error: e2 } = await sb.from("decisions").select("id,data").eq("user_id", uid);
    if (e2) throw new Error(e2.message);
    for (const row of rows || []) {
      if (row.id === "_settings" || !row.data) continue;
      for (const n of notesFor({ ...row.data, id: row.id }, today, tz)) {
        const { error: e3 } = await sb.from("decision_push_log").insert({ user_id: uid, key: n.key });
        if (e3) { if (e3.code === "23505") continue; throw new Error(e3.message); }
        sent += await sendTo(uid, { title: n.title, body: n.body, tag: n.key.split(":").slice(0, 2).join(":"), url: n.url });
      }
    }
  }
  return sent;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return out({ ok: true });
  try {
    const url = new URL(req.url);
    let body: any = {};
    if (req.method === "POST") { try { body = await req.json(); } catch (_) { body = {}; } }
    const action = url.searchParams.get("action") || body.action;
    const k = await keys();
    if (action === "key") return out({ ok: true, key: k.public_key });
    if (action === "test") {
      const uid = await userOf(req);
      if (!uid) return out({ ok: false, error: "auth" }, 401);
      const n = await sendTo(uid, { title: "事后诸葛亮", body: "通知开好了。复盘到期、检查日、决定日那天早上会叫你。", tag: "test", url: "./" });
      return out({ ok: true, sent: n });
    }
    if (action === "cron") {
      if (req.headers.get("x-cron-secret") !== k.cron_secret) return out({ ok: false, error: "secret" }, 401);
      return out({ ok: true, sent: await runCron() });
    }
    return out({ ok: false, error: "action" }, 400);
  } catch (e: any) {
    return out({ ok: false, error: String(e?.message || e) }, 500);
  }
});
