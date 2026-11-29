const fs = require("fs");

const owner = "falllendev";
const repo = "Cat-bot";
const webhookUrl = process.env.DISCORD_WEBHOOK_URL;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const pickRandom = (list) =>
  Array.isArray(list) && list.length ? list[Math.floor(Math.random() * list.length)] : null;

// Hour (0-23) in the given time zone, e.g. "America/Detroit"
function localHour(timeZone) {
  try {
    const h = new Intl.DateTimeFormat("en-US", { hour: "numeric", hour12: false, timeZone }).format(new Date());
    return Number(h) % 24;
  } catch (e) {
    return new Date().getUTCHours();
  }
}

function dayPart(hour) {
  if (hour >= 5 && hour < 12) return "morning";
  if (hour >= 12 && hour < 17) return "afternoon";
  if (hour >= 17 && hour < 22) return "evening";
  return "night";
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, "utf-8")); } catch (e) { return fallback; }
}

// fetch that retries on network errors / timeouts, HTTP 429 (waits as long as
// Discord asks) and HTTP 5xx. Other errors (400, 401, 404...) are returned
// straight away because retrying them would never help.
async function fetchWithRetry(url, options, label, attempts = 5) {
  for (let i = 1; i <= attempts; i++) {
    const lastTry = i === attempts;
    try {
      const res = await fetch(url, { ...options, signal: AbortSignal.timeout(30000) });
      if (res.status !== 429 && res.status < 500) return res;
      if (lastTry) return res;

      let waitMs = Math.min(1000 * 2 ** i, 30000);
      const retryAfter = Number(res.headers.get("retry-after"));
      if (retryAfter > 0) waitMs = Math.min(retryAfter * 1000 + 250, 60000);
      console.log(`${label}: HTTP ${res.status}, retry ${i}/${attempts - 1} in ${Math.round(waitMs / 1000)}s`);
      await sleep(waitMs);
    } catch (err) {
      if (lastTry) throw err;
      const waitMs = Math.min(1000 * 2 ** i, 30000);
      console.log(`${label}: ${err.message}, retry ${i}/${attempts - 1} in ${Math.round(waitMs / 1000)}s`);
      await sleep(waitMs);
    }
  }
}

async function main() {
  if (!webhookUrl) {
    throw new Error("DISCORD_WEBHOOK_URL environment variable is not set");
  }

  let config = {};
  try {
    config = JSON.parse(fs.readFileSync("config.json", "utf-8"));
  } catch (e) {
    console.warn("Could not read config.json, using defaults:", e.message);
  }

  // Pause switch (dashboard). "Post now" from the dashboard sets FORCE_POST to bypass it.
  if (config.paused && process.env.FORCE_POST !== "true") {
    console.log("Hourly posts are paused (config.paused). Skipping this run.");
    return;
  }

  const features = { greetings: true, facts: true, golden: true, ...(config.features || {}) };
  const extras = readJson("extras.json", {});

  // The workflow already checked out the repo, so read the photo list from disk.
  // (This used to call the GitHub API, which is rate-limited when it comes from
  // GitHub's shared runner IPs and was the most likely cause of random failures.)
  const images = fs
    .readdirSync(".")
    .filter((name) => /\.(jpe?g|png|gif)$/i.test(name) && fs.statSync(name).isFile());
  if (images.length === 0) throw new Error("No image files found in repository");

  const pick = images[Math.floor(Math.random() * images.length)];
  const imageUrl = `https://raw.githubusercontent.com/${owner}/${repo}/main/${encodeURIComponent(pick)}`;

  // Pick the role for the current UTC hour, falling back to the general roleId if none is set
  const currentUtcHour = new Date().getUTCHours().toString();
  const hourRoles = config.hourRoles || {};
  const roleToUse = hourRoles[currentUtcHour] || config.roleId || null;
  const message = config.message || "Hourly cat photo is here!";

  // Rare golden-cat post (about 1 in 25 by default)
  const goldenChance = typeof config.goldenChance === "number" ? config.goldenChance : 0.04;
  const golden = features.golden && Math.random() < goldenChance;

  // Time-of-day greeting, based on config.timezone (default America/Detroit)
  let greeting = null;
  if (features.greetings && !golden) {
    const part = dayPart(localHour(config.timezone || "America/Detroit"));
    greeting = pickRandom((extras.greetings || {})[part]);
  }

  // One cat fact or caption per post
  let extraLine = null;
  if (features.facts) {
    const pool = [
      ...(extras.facts || []).map((t) => `💡 Cat fact: ${t}`),
      ...(extras.captions || []).map((t) => `😹 ${t}`),
    ];
    extraLine = pickRandom(pool);
  }

  const head = golden
    ? `✨🌟 **GOLDEN CAT ALERT!** 🌟✨ A rare golden cat has appeared. ${message}`
    : greeting ? `${greeting} ${message}` : message;
  const lines = [roleToUse ? `<@&${roleToUse}> ${head}` : head];
  if (extraLine) lines.push(extraLine);
  lines.push(imageUrl);
  const content = lines.join("\n");

  const discordRes = await fetchWithRetry(
    webhookUrl,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        content,
        allowed_mentions: roleToUse ? { roles: [roleToUse] } : { parse: [] },
      }),
    },
    "Discord webhook"
  );
  if (!discordRes.ok) {
    const body = await discordRes.text().catch(() => "");
    throw new Error(`Discord webhook failed: ${discordRes.status} ${discordRes.statusText} ${body}`.trim());
  }
  console.log("Posted:", imageUrl, "| Role used:", roleToUse || "none", golden ? "| GOLDEN" : "");

  // The photo is already posted at this point, so a problem saving history
  // must never turn the whole run red.
  try {
    let history = readJson("history.json", []);
    if (!Array.isArray(history)) history = [];

    let stats = readJson("stats.json", { totalPosts: 0 });
    // First run with per-photo counts: start from whatever history we already have
    if (!stats.perPhoto || typeof stats.perPhoto !== "object") {
      stats.perPhoto = {};
      for (const h of history) stats.perPhoto[h.photo] = (stats.perPhoto[h.photo] || 0) + 1;
    }

    history.unshift(golden
      ? { photo: pick, timestamp: new Date().toISOString(), golden: true }
      : { photo: pick, timestamp: new Date().toISOString() });
    history = history.slice(0, 200);
    fs.writeFileSync("history.json", JSON.stringify(history, null, 2));

    stats.totalPosts = (stats.totalPosts || 0) + 1;
    if (golden) stats.goldenPosts = (stats.goldenPosts || 0) + 1;
    stats.perPhoto[pick] = (stats.perPhoto[pick] || 0) + 1;
    for (const name of Object.keys(stats.perPhoto)) {      // drop photos that were deleted
      if (!images.includes(name)) delete stats.perPhoto[name];
    }
    fs.writeFileSync("stats.json", JSON.stringify(stats, null, 2));
  } catch (e) {
    console.warn("Posted OK, but could not save history/stats:", e.message);
  }
}

main().catch((err) => {
  console.error("Error:", err.message);
  process.exit(1);
});
