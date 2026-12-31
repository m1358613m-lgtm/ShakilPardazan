/**
 * SHAKIL WHALE HUNTER — three-family scheduler + SCALP entry gate
 * Deploy only to the separate "shakil-scheduler" Worker.
 * The market-data Worker named "shakil" is intentionally untouched.
 */
const API_VERSION = "2022-11-28";
const REPORT_URL = "https://m1358613m-lgtm.github.io/ShakilWhaleHunter/scheduled-status.json";
const MAX_REPORT_AGE_MS = 15 * 60 * 1000;
const ALERT_COOLDOWN_SECONDS = 6 * 60 * 60;
const MAX_ENTRY_DEVIATION_PCT = 0.30;
const REQUIRED_FAMILIES = ["VOLUME", "STRUCTURE", "TREND"];

export default {
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(runScheduledCycle(env));
  },

  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "POST" && url.pathname === "/telegram/webhook") {
      if (!env.TELEGRAM_WEBHOOK_SECRET ||
          request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.TELEGRAM_WEBHOOK_SECRET) {
        return new Response("Unauthorized", { status: 401 });
      }
      if (!env.ALERT_STATE || !env.TELEGRAM_BOT_TOKEN) {
        return new Response("Telegram storage is not configured", { status: 503 });
      }
      try {
        const update = await request.json();
        const message = update && update.message;
        const chatId = message && message.chat && message.chat.id;
        const command = String(message && message.text || "").trim().split(/\\s+/, 1)[0].toLowerCase();
        if (chatId && command === "/start") {
          await setTelegramSubscriber(env, chatId, true);
          await sendTelegramToChat(env, chatId,
            "✅ عضویت شما در SHAKIL PARDAZAN فعال شد. از این پس سیگنال‌های قطعی برای شما ارسال می‌شوند. برای لغو عضویت /stop را بفرستید.");
        } else if (chatId && command === "/stop") {
          await setTelegramSubscriber(env, chatId, false);
          await sendTelegramToChat(env, chatId, "عضویت شما لغو شد. برای عضویت دوباره /start را بفرستید.");
        }
        return new Response("OK");
      } catch (error) {
        console.error("Telegram webhook error:", error && error.stack ? error.stack : error);
        return new Response("Webhook processing failed", { status: 500 });
      }
    }
    if (request.method !== "GET") {
      return new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET, POST" } });
    }
    const githubReady = Boolean(env.GH_TOKEN && env.GH_OWNER && env.GH_REPO && env.GH_WORKFLOW && env.GH_REF);
    const telegramReady = Boolean(env.TELEGRAM_BOT_TOKEN && env.ALERT_STATE);
    const storageReady = Boolean(env.ALERT_STATE);
    const ready = githubReady && telegramReady && storageReady;
    return Response.json({
      service: "SHAKIL PARDAZAN Scheduler",
      ready,
      schedule: "*/5 * * * *",
      githubReady,
      telegramReady,
      alertStorageReady: storageReady,
      telegramWebhookPath: "/telegram/webhook",
      reportSchema: 3,
      familyModel: "VOLUME + STRUCTURE + TREND; SCALP=ENTRY_GATE",
      note: "Health check only. Cron processes the latest completed report, then dispatches the next scan."
    }, { status: ready ? 200 : 503 });
  }
};

async function runScheduledCycle(env) {
  console.log("Scheduler cycle started.");
  try {
    await processLatestReport(env);
  } catch (error) {
    console.error("Report/Telegram processing failed:", error && error.stack ? error.stack : error);
  }

  try {
    await dispatchScan(env);
  } catch (error) {
    console.error("GitHub scan dispatch failed:", error && error.stack ? error.stack : error);
  }
}

async function processLatestReport(env) {
  if (!env.ALERT_STATE || !env.TELEGRAM_BOT_TOKEN) {
    throw new Error("Missing ALERT_STATE or TELEGRAM_BOT_TOKEN.");
  }

  const setupKey = "telegram_setup_test_v2";
  if (await env.ALERT_STATE.get(setupKey) !== "sent") {
    await sendTelegram(env,
      "✅ اتصال تلگرام SHAKIL WHALE HUNTER برقرار شد. از این پس فقط سیگنال‌های تأییدشده سه‌خانواده‌ای با تأیید جداگانه SCALP ارسال می‌شوند. این ربات هیچ سفارشی اجرا نمی‌کند.");
    await env.ALERT_STATE.put(setupKey, "sent");
  }

  const response = await fetch(REPORT_URL + "?v=" + Date.now(), {
    headers: { Accept: "application/json", "Cache-Control": "no-cache" }
  });
  if (!response.ok) throw new Error("Report HTTP " + response.status);
  const report = await response.json();

  console.log("Latest report:", JSON.stringify({
    schemaVersion: report.schemaVersion || null,
    runId: report.runId || null,
    scannedAt: report.scannedAt || null,
    status: report.status || null,
    rowCount: Array.isArray(report.rows) ? report.rows.length : 0,
    signalCount: Array.isArray(report.signals) ? report.signals.length : 0,
    scanConfig: report.scanConfig || null
  }));

  if (report.schemaVersion !== 3 || !Array.isArray(report.signals)) {
    console.log("Report ignored: structured three-family schemaVersion=3 is required.");
    return;
  }
  if (report.status !== "success" || !report.scannedAt ||
      Number(report.errorCount || 0) !== 0 ||
      Number(report.scanConfig?.activeFamilyCount || 0) !== 3) {
    console.log("Report ignored: scan is incomplete, has errors, or does not have all three independent families.");
    return;
  }

  const scannedAtMs = Date.parse(report.scannedAt);
  const reportAgeMs = Date.now() - scannedAtMs;
  if (!Number.isFinite(scannedAtMs) || reportAgeMs > MAX_REPORT_AGE_MS ||
      scannedAtMs > Date.now() + 60000) {
    console.log("Report ignored: stale or invalid timestamp. AgeMs=" + reportAgeMs);
    return;
  }

  const activeNames = Array.isArray(report.scanConfig.activeFamilyNames)
    ? report.scanConfig.activeFamilyNames.map(x => String(x).toUpperCase()).sort()
    : [];
  if (REQUIRED_FAMILIES.slice().sort().some((name, index) => activeNames[index] !== name) ||
      activeNames.length !== REQUIRED_FAMILIES.length) {
    console.log("Report ignored: active family set is not exactly VOLUME, STRUCTURE, TREND.");
    return;
  }

  const reportKey = "processed_report:v3:" + String(report.runId || report.scannedAt);
  if (await env.ALERT_STATE.get(reportKey)) {
    console.log("Report already processed; duplicate processing skipped.");
    return;
  }

  const configuredMinimum = Number(report.scanConfig.minFamilies);
  const configuredStrength = Number(report.scanConfig.minStrength);
  if (configuredMinimum !== 3 ||
      !Number.isFinite(configuredStrength) || configuredStrength < 40 || configuredStrength > 90) {
    console.log("Report ignored: invalid scan thresholds.");
    return;
  }

  const stats = { signals: report.signals.length, qualified: 0, sent: 0, deduped: 0, rejected: {} };
  for (const rawSignal of report.signals) {
    const result = validateSignal(rawSignal, configuredMinimum, configuredStrength);
    if (!result.signal) {
      const reason = result.reason || "validation_failed";
      stats.rejected[reason] = (stats.rejected[reason] || 0) + 1;
      continue;
    }

    const signal = result.signal;
    stats.qualified++;
    const dedupeKey = "signal:v2:" + signal.symbol + ":" + signal.direction;
    const previousRaw = await env.ALERT_STATE.get(dedupeKey) ||
      await env.ALERT_STATE.get("signal:" + signal.symbol + ":" + signal.direction);
    if (previousRaw) {
      try {
        const previous = JSON.parse(previousRaw);
        const sameEntry = Number(previous.entry) > 0 &&
          Math.abs(signal.entry - Number(previous.entry)) / Number(previous.entry) * 100 <= MAX_ENTRY_DEVIATION_PCT;
        const recent = Number.isFinite(Number(previous.sentAt)) &&
          Date.now() - Number(previous.sentAt) < ALERT_COOLDOWN_SECONDS * 1000;
        if (sameEntry && recent) {
          stats.deduped++;
          continue;
        }
      } catch (_) {
        console.log("Unreadable signal dedupe state; rechecking " + signal.symbol + ".");
      }
    }

    await sendTelegram(env, formatSignalMessage(signal, report.scannedAt));
    stats.sent++;
    await env.ALERT_STATE.put(dedupeKey, JSON.stringify({
      entry: signal.entry,
      sentAt: Date.now(),
      runId: String(report.runId || "")
    }), { expirationTtl: ALERT_COOLDOWN_SECONDS });
  }

  await env.ALERT_STATE.put(reportKey, "done", { expirationTtl: 24 * 60 * 60 });
  console.log("Three-family Telegram processing complete: " + JSON.stringify(stats));

  if (Array.isArray(report.nearCandidates) && report.nearCandidates.length) {
    console.log("Near candidates are informational only; none are sent as alerts. Count=" + report.nearCandidates.length);
  }
}

function validateSignal(raw, requiredFamilies, minStrength) {
  const fail = reason => ({ signal: null, reason });
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return fail("malformed_signal");

  const symbol = String(raw.symbol || "").trim().toUpperCase();
  const direction = String(raw.direction || "").trim().toUpperCase();
  if (!symbol || !/^[A-Z0-9_]{3,40}$/.test(symbol)) return fail("invalid_symbol");
  if (direction !== "LONG" && direction !== "SHORT") return fail("invalid_direction");

  const activeFamilyCount = Number(raw.activeFamilyCount);
  const rowRequired = Number(raw.requiredFamilies);
  const familyCount = Number(raw.familyCount);
  if (activeFamilyCount !== 3 || rowRequired !== requiredFamilies ||
      !Number.isFinite(familyCount) || familyCount !== 3 || requiredFamilies !== 3) {
    return fail("family_count_or_threshold_mismatch");
  }

  if (!raw.families || typeof raw.families !== "object") return fail("missing_family_votes");
  let aligned = 0;
  for (const name of REQUIRED_FAMILIES) {
    const vote = raw.families[name];
    const voteDirection = String(vote && vote.direction || "").toUpperCase();
    if (!["LONG", "SHORT", "WAIT"].includes(voteDirection)) return fail("invalid_or_missing_vote_" + name);
    if (voteDirection === "SHORT" && direction === "LONG") return fail("opposing_vote_" + name);
    if (voteDirection === "LONG" && direction === "SHORT") return fail("opposing_vote_" + name);
    if (voteDirection === direction) aligned++;
  }
  if (aligned < requiredFamilies || aligned !== familyCount) return fail("family_vote_count_mismatch");

  if (!raw.confirm || raw.confirm.ok !== true) return fail("entry_confirmation_not_true");
  if (String(raw.confirm.scalpDirection || "").toUpperCase() !== direction) return fail("scalp_entry_direction_mismatch");
  const reason = String(raw.reason || "").toUpperCase();
  if (reason.includes("CONFLICT") || reason.includes("NO SETUP") ||
      reason.includes("SCAN INCOMPLETE") || reason.includes("DATA")) {
    return fail("blocked_reason");
  }

  const strength = toNumber(raw.strength);
  if (!Number.isFinite(strength) || strength < minStrength || strength > 100) {
    return fail("strength_below_configured_minimum");
  }

  const price = toNumber(raw.price);
  const levels = raw.levels || {};
  const entry = toNumber(levels.entry);
  const stop = toNumber(levels.sl);
  const tp1 = toNumber(levels.tp1);
  const tp2 = toNumber(levels.tp2);
  const tp3 = toNumber(levels.tp3);
  if (![price, entry, stop, tp1, tp2, tp3].every(x => Number.isFinite(x) && x > 0)) {
    return fail("missing_or_invalid_price_levels");
  }

  const deviationPct = Math.abs(entry - price) / price * 100;
  if (!Number.isFinite(deviationPct) || deviationPct > MAX_ENTRY_DEVIATION_PCT) {
    return fail("entry_deviation_over_0.30pct");
  }

  const ordered = direction === "LONG"
    ? stop < entry && entry < tp1 && tp1 < tp2 && tp2 < tp3
    : tp3 < tp2 && tp2 < tp1 && tp1 < entry && entry < stop;
  if (!ordered) return fail("invalid_sl_tp_order");

  return {
    signal: {
      symbol, direction, strength, price, entry, stop, tp1, tp2, tp3,
      familyCount, activeFamilyCount, requiredFamilies,
      scalpDirection: String(raw.confirm.scalpDirection).toUpperCase(),
      agreement: familyCount + " از 3 خانواده؛ حداقل " + requiredFamilies,
      families: REQUIRED_FAMILIES.map(name => name + ":" + String(raw.families[name].direction)).join(" / "),
      entryDeviationPct: deviationPct
    },
    reason: null
  };
}

function toNumber(value) {
  if (typeof value === "number") return value;
  const text = String(value === null || value === undefined ? "" : value)
    .replace(/[۰-۹]/g, d => String("۰۱۲۳۴۵۶۷۸۹".indexOf(d)))
    .replace(/[٠-٩]/g, d => String("٠١٢٣٤٥٦٧٨٩".indexOf(d)))
    .replace(/,/g, "")
    .trim();
  const match = text.match(/^-?\d+(?:\.\d+)?/);
  return match ? Number(match[0]) : NaN;
}

function formatSignalMessage(signal, scannedAt) {
  const time = new Date(scannedAt).toLocaleString("fa-IR", { timeZone: "Asia/Tehran" });
  return [
    "🚨 SHAKIL WHALE HUNTER — سیگنال قطعی سه‌خانواده‌ای + تأیید ورود",
    "",
    "نماد: " + signal.symbol,
    "جهت: " + (signal.direction === "LONG" ? "🟢 LONG" : "🔴 SHORT"),
    "قیمت بازار: " + signal.price,
    "ورود: " + signal.entry,
    "حد ضرر: " + signal.stop,
    "هدف ۱: " + signal.tp1,
    "هدف ۲: " + signal.tp2,
    "هدف ۳: " + signal.tp3,
    "قدرت: " + signal.strength + "/100",
    "توافق: " + signal.agreement,
    "خانواده‌ها: " + signal.families,
    "تأیید مستقل ورود: SCALP " + signal.scalpDirection,
    "فاصله ورود از بازار: " + signal.entryDeviationPct.toFixed(3) + "%",
    "",
    "زمان اسکن: " + time,
    "این پیام فقط اطلاع‌رسانی است؛ هیچ سفارشی خودکار اجرا نمی‌شود."
  ].join("\n");
}

function getTelegramChatIds(env) {
  const raw = String(env.TELEGRAM_CHAT_ID || "");
  return [...new Set(raw.split(",").map(value => value.trim()).filter(value => /^-?\\d+$/.test(value)))];
}

async function getTelegramRecipients(env) {
  const recipients = new Set(getTelegramChatIds(env));
  const raw = await env.ALERT_STATE.get("telegram_subscribers_v1");
  if (raw) {
    try {
      const subscribers = JSON.parse(raw);
      if (Array.isArray(subscribers)) {
        for (const id of subscribers) {
          const value = String(id);
          if (/^-?\\d+$/.test(value)) recipients.add(value);
        }
      }
    } catch (_) {
      console.error("Telegram subscriber list is unreadable.");
    }
  }
  return [...recipients];
}

async function setTelegramSubscriber(env, chatId, enabled) {
  const key = "telegram_subscribers_v1";
  const raw = await env.ALERT_STATE.get(key);
  let subscribers = [];
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) subscribers = parsed.map(String).filter(id => /^-?\\d+$/.test(id));
    } catch (_) {}
  }
  const id = String(chatId);
  subscribers = subscribers.filter(existing => existing !== id);
  if (enabled) subscribers.push(id);
  await env.ALERT_STATE.put(key, JSON.stringify([...new Set(subscribers)]));
}

async function sendTelegramToChat(env, chatId, message) {
  const response = await fetch("https://api.telegram.org/bot" + env.TELEGRAM_BOT_TOKEN + "/sendMessage", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text: message, disable_web_page_preview: true })
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || result.ok !== true) {
    throw new Error("Telegram sendMessage failed: HTTP " + response.status + " " + JSON.stringify(result).slice(0, 400));
  }
}

async function sendTelegram(env, message) {
  const chatIds = await getTelegramRecipients(env);
  if (!chatIds.length) throw new Error("No Telegram recipients are subscribed.");
  const failures = [];
  let succeeded = 0;
  for (const chatId of chatIds) {
    try {
      await sendTelegramToChat(env, chatId, message);
      succeeded++;
    } catch (error) {
      failures.push(String(error && error.message || error));
      console.error("Telegram delivery failed for one recipient:", error);
    }
  }
  if (failures.length) {
    throw new Error("Telegram delivery incomplete: " + succeeded + "/" + chatIds.length +
      " recipients succeeded. " + failures.join(" | "));
  }
  console.log("Telegram delivery succeeded for " + succeeded + " recipients.");
}

async function dispatchScan(env) {
  const required = ["GH_TOKEN", "GH_OWNER", "GH_REPO", "GH_WORKFLOW", "GH_REF"];
  const missing = required.filter(key => !env[key]);
  if (missing.length) throw new Error("Missing settings: " + missing.join(", "));

  const url = "https://api.github.com/repos/" +
    encodeURIComponent(env.GH_OWNER) + "/" + encodeURIComponent(env.GH_REPO) +
    "/actions/workflows/" + encodeURIComponent(env.GH_WORKFLOW) + "/dispatches";

  const response = await fetch(url, {
    method: "POST",
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: "Bearer " + env.GH_TOKEN,
      "X-GitHub-Api-Version": API_VERSION,
      "Content-Type": "application/json",
      "User-Agent": "shakil-whale-hunter-cloudflare-scheduler"
    },
    body: JSON.stringify({
      ref: env.GH_REF,
      inputs: { trigger_source: "cloudflare_scheduler" }
    })
  });

  if (response.status !== 204) {
    const details = await response.text();
    throw new Error("GitHub workflow dispatch failed (" + response.status + "): " + details.slice(0, 700));
  }
  console.log("Dispatched three-family scan at " + new Date().toISOString());
}
