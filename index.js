// server/index.js — full backend with Roblox cookie auth
import express from "express";
import cors from "cors";
import crypto from "crypto";
import { createClient } from "@supabase/supabase-js";

const app = express();
app.use(express.json());
app.use(cors({
  origin: "https://rbxbet.netlify.app",
  credentials: true,
}));

// ── Supabase ──────────────────────────────────────────
const sb = createClient(
  "https://viwguhwcqjygqghxskql.supabase.co",
  process.env.SUPABASE_SECRET_KEY
);

// ── Roblox ────────────────────────────────────────────
const RBX_API = "https://apis.roblox.com";
const RBX_KEY = (process.env.RBX_OPEN_CLOUD_KEY || "").trim();
const UNIVERSE_ID = process.env.RBX_UNIVERSE_ID;

// ── helpers ───────────────────────────────────────────
async function getBalance(userId) {
  const { data, error } = await sb.from("balances").select("robux").eq("user_id", userId).maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) {
    await sb.from("balances").insert({ user_id: userId, robux: 0 });
    return 0;
  }
  return data.robux;
}

async function addBalance(userId, delta) {
  const cur = await getBalance(userId);
  const next = cur + delta;
  if (next < 0) throw new Error("insufficient");
  const { error } = await sb.from("balances").update({ robux: next, updated_at: new Date() }).eq("user_id", userId);
  if (error) throw new Error(error.message);
  return next;
}

async function logTx(userId, kind, robux, status, extra = {}) {
  await sb.from("transactions").insert({ user_id: userId, kind, robux, status, meta: extra });
}

async function createPass(priceRobux, prefix) {
  const form = new FormData();
  const shortId = crypto.randomBytes(4).toString("hex");
  form.append("name", `${prefix}-${shortId}-${priceRobux}`);
  form.append("description", prefix === "wd" ? "withdrawal" : "deposit");
  form.append("price", String(priceRobux));
  form.append("isForSale", "true");
  
  const res = await fetch(
    `${RBX_API}/game-passes/v1/universes/${UNIVERSE_ID}/game-passes`,
    { method: "POST", headers: { "x-api-key": RBX_KEY }, body: form }
  );
  const text = await res.text();
  if (!res.ok) throw new Error(`pass create failed ${res.status}: ${text}`);
  return JSON.parse(text);
}

// ── AUTH ──────────────────────────────────────────────
app.post("/api/auth/login", async (req, res) => {
  try {
    const { cookie } = req.body;
    if (!cookie) return res.status(400).json({ error: "no cookie" });

    // Verify the cookie and get the user ID from Roblox
    const authRes = await fetch("https://users.roblox.com/v1/users/authenticated", {
      headers: { Cookie: `.ROBLOSECURITY=${cookie}` }
    });
    
    if (!authRes.ok) {
      return res.status(401).json({ error: "invalid cookie" });
    }

    const userData = await authRes.json();
    
    // Set our own cookie with their Roblox User ID
    res.setHeader(
      "Set-Cookie",
      `uid=rbx-${userData.id}; Path=/; Max-Age=31536000; SameSite=None; Secure`
    );

    res.json({ ok: true, userId: `rbx-${userData.id}`, username: userData.name });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── cookie middleware ─────────────────────────────────
app.use((req, res, next) => {
  const raw = req.headers.cookie || "";
  const match = raw.match(/(?:^|;\s*)uid=([^;]+)/);
  req.userId = match ? match[1] : null;
  next();
});

// ── DEPOSIT: create the pass ──────────────────────────
app.post("/api/deposit/create", async (req, res) => {
  try {
    if (!req.userId) return res.status(401).json({ error: "login required" });
    const { robux } = req.body;
    if (!robux || robux < 2) return res.status(400).json({ error: "minimum deposit is 2 robux" });
    
    const pass = await createPass(robux, "dp");
    await logTx(req.userId, "deposit", robux, "pending", { gamePassId: pass.gamePassId });
    
    res.json({
      ok: true,
      gamePassId: pass.gamePassId,
      price: robux,
      buyUrl: `https://www.roblox.com/game-pass/${pass.gamePassId}/`,
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── DEPOSIT: confirm ──────────────────────────────────
app.post("/api/deposit", async (req, res) => {
  try {
    if (!req.userId) return res.status(401).json({ error: "login required" });
    const { gamePassId, robux } = req.body;
    
    const check = await fetch(
      `${RBX_API}/game-passes/v1/game-passes/${gamePassId}`,
      { headers: { "x-api-key": RBX_KEY } }
    );
    const pass = await check.json();
    if (!pass || pass.price !== robux) return res.status(400).json({ error: "pass mismatch" });
    
    await addBalance(req.userId, robux);
    await logTx(req.userId, "deposit", robux, "confirmed", { gamePassId });
    res.json({ ok: true, credited: robux });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── WITHDRAW (Fixed) ──────────────────────────────────
app.post("/api/withdraw", async (req, res) => {
  try {
    if (!req.userId) return res.status(401).json({ error: "login required" });
    const { robux } = req.body;
    const bal = await getBalance(req.userId);
    if (bal < robux) return res.status(400).json({ error: "insufficient balance" });

    // Create the withdrawal pass
    const pass = await createPass(robux, "wd");
    
    // Deduct balance
    await addBalance(req.userId, -robux);
    await logTx(req.userId, "withdraw", robux, "pending", { gamePassId: pass.gamePassId });
    
    res.json({ 
      ok: true, 
      gamePassId: pass.gamePassId, 
      buyUrl: `https://www.roblox.com/game-pass/${pass.gamePassId}/`,
      note: "Withdrawal created. Stock account must buy this pass." 
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ... (keep TOWERS and MINES routes exactly as they are) ...

// ── BALANCE ───────────────────────────────────────────
app.get("/api/balance", async (req, res) => {
  try {
    if (!req.userId) return res.status(401).json({ error: "login required" });
    res.json({ robux: await getBalance(req.userId) });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.listen(process.env.PORT || 3000, () => console.log("up"));
