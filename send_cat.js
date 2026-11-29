const fs = require("fs");

const owner = "falllendev";
const repo = "Cat-bot";
const webhookUrl = process.env.DISCORD_WEBHOOK_URL;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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

  const content = roleToUse ? `<@&${roleToUse}> ${message}\n${imageUrl}` : `${message}\n${imageUrl}`;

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
  console.log("Posted:", imageUrl, "| Role used:", roleToUse || "none");

  // The photo is already posted at this point, so a problem saving history
  // must never turn the whole run red.
  try {
    let history = [];
    try { history = JSON.parse(fs.readFileSync("history.json", "utf-8")); } catch (e) { history = []; }
    history.unshift({ photo: pick, timestamp: new Date().toISOString() });
    history = history.slice(0, 200);
    fs.writeFileSync("history.json", JSON.stringify(history, null, 2));

    let stats = { totalPosts: 0 };
    try { stats = JSON.parse(fs.readFileSync("stats.json", "utf-8")); } catch (e) { stats = { totalPosts: 0 }; }
    stats.totalPosts = (stats.totalPosts || 0) + 1;
    fs.writeFileSync("stats.json", JSON.stringify(stats, null, 2));
  } catch (e) {
    console.warn("Posted OK, but could not save history/stats:", e.message);
  }
}

main().catch((err) => {
  console.error("Error:", err.message);
  process.exit(1);
});
