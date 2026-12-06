// server/index.js — full backend, working deposit & withdraw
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

// ── cookie identity ───────────────────────────────────
app.use((req, res, next) => {
  const raw = req.headers.cookie || "";
  const match = raw.match(/(?:^|;\s*)uid=([^;]+)/);
  let uid = match && match[1];
  if (!uid) {
    uid = crypto.randomUUID();
    res.setHeader(
      "Set-Cookie",
      `uid=${uid}; Path=/; Max-Age=31536000; SameSite=None; Secure`
    );
  }
  req.userId = uid;
  next();
});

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

// ── create a game pass via Roblox Open Cloud ──────────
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

// ── DEPOSIT: create the pass ──────────────────────────
app.post("/api/deposit/create", async (req, res) => {
  try {
    const { robux } = req.body;
    if (!robux || robux < 2) {
      return res.status(400).json({ error: "minimum deposit is 2 robux" });
    }
    const pass = await createPass(robux, "dp");
    await logTx(req.userId, "deposit", robux, "pending", {
      gamePassId: pass.gamePassId,
      stage: "created",
    });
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

// ── DEPOSIT: confirm the purchase ─────────────────────
app.post("/api/deposit", async (req, res) => {
  try {
    const { gamePassId, robux } = req.body;
    if (robux < 2) return res.status(400).json({ error: "minimum deposit is 2 robux" });
    const check = await fetch(
      `${RBX_API}/game-passes/v1/game-passes/${gamePassId}`,
      { headers: { "x-api-key": RBX_KEY } }
    );
    const pass = await check.json();
    if (!pass || pass.price !== robux) {
      return res.status(400).json({ error: "pass mismatch" });
    }
    await addBalance(req.userId, robux);
    await logTx(req.userId, "deposit", robux, "confirmed", { gamePassId });
    res.json({ ok: true, credited: robux });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── WITHDRAW: create the pass for the user ────────────
app.post("/api/withdraw", async (req, res) => {
  try {
    const { robux } = req.body;
    const bal = await getBalance(req.userId);
    if (bal < robux) return res.status(400).json({ error: "insufficient balance" });

    // Create the withdrawal pass
    const pass = await createPass(robux, "wd");
    
    // Deduct the balance immediately to prevent double-spending
    await addBalance(req.userId, -robux);
    
    await logTx(req.userId, "withdraw", robux, "pending", { 
      gamePassId: pass.gamePassId,
      stockAccountRequired: true 
    });
    
    res.json({ 
      ok: true, 
      gamePassId: pass.gamePassId, 
      buyUrl: `https://www.roblox.com/game-pass/${pass.gamePassId}/`,
      note: "Withdrawal created. Stock account must buy this pass to complete." 
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── TOWERS ────────────────────────────────────────────
const TOWERS_ROWS = 8, TOWERS_COLS = 3, TOWERS_MULT = 1.32;

app.post("/api/towers/start", async (req, res) => {
  try {
    const { bet } = req.body;
    const bal = await getBalance(req.userId);
    if (bal < bet) return res.status(400).json({ error: "insufficient" });
    await addBalance(req.userId, -bet);
    const { data, error } = await sb.from("towers_games").insert({
      user_id: req.userId, bet, rows_total: TOWERS_ROWS,
      rows_cleared: 0, mine_col: Math.floor(Math.random() * TOWERS_COLS),
      multiplier: 1.0, status: "active",
    }).select().single();
    if (error) throw new Error(error.message);
    res.json({ id: data.id, rowsCleared: 0, multiplier: 1.0 });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/towers/pick", async (req, res) => {
  try {
    const { gameId, col } = req.body;
    const { data: g, error } = await sb.from("towers_games").select("*").eq("id", gameId).eq("user_id", req.userId).single();
    if (error || !g || g.status !== "active") return res.status(400).json({ error: "bad game" });
    if (col === g.mine_col) {
      await sb.from("towers_games").update({ status: "busted" }).eq("id", gameId);
      await logTx(req.userId, "bet", g.bet, "confirmed", { game: "towers", lost: true });
      return res.json({ busted: true, lost: g.bet });
    }
    const cleared = g.rows_cleared + 1;
    const mult = +(Math.pow(TOWERS_MULT, cleared)).toFixed(2);
    const cashed = cleared >= TOWERS_ROWS;
    await sb.from("towers_games").update({
      rows_cleared: cleared, multiplier: mult,
      mine_col: Math.floor(Math.random() * TOWERS_COLS),
      status: cashed ? "cashed" : "active",
    }).eq("id", gameId);
    if (cashed) {
      const payout = Math.floor(g.bet * mult);
      await addBalance(req.userId, payout);
      await logTx(req.userId, "payout", payout, "confirmed", { game: "towers" });
      return res.json({ cashed: true, payout, multiplier: mult });
    }
    res.json({ rowsCleared: cleared, multiplier: mult });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/towers/cashout", async (req, res) => {
  try {
    const { gameId } = req.body;
    const { data: g, error } = await sb.from("towers_games").select("*").eq("id", gameId).eq("user_id", req.userId).single();
    if (error || !g || g.status !== "active" || g.rows_cleared === 0) return res.status(400).json({ error: "bad game" });
    const payout = Math.floor(g.bet * g.multiplier);
    await addBalance(req.userId, payout);
    await sb.from("towers_games").update({ status: "cashed" }).eq("id", gameId);
    await logTx(req.userId, "payout", payout, "confirmed", { game: "towers" });
    res.json({ payout, multiplier: g.multiplier });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── MINES ─────────────────────────────────────────────
const MINES_GRID = 25, MINES_MULT = 1.15;

function makeMines(count) {
  const set = new Set();
  while (set.size < count) set.add(Math.floor(Math.random() * MINES_GRID));
  return [...set];
}

app.post("/api/mines/start", async (req, res) => {
  try {
    const { bet, mineCount = 3 } = req.body;
    const bal = await getBalance(req.userId);
    if (bal < bet) return res.status(400).json({ error: "insufficient" });
    await addBalance(req.userId, -bet);
    const { data, error } = await sb.from("mines_games").insert({
      user_id: req.userId, bet, grid_size: MINES_GRID, mine_count: mineCount,
      revealed: [], mines: makeMines(mineCount), multiplier: 1.0, status: "active",
    }).select().single();
    if (error) throw new Error(error.message);
    res.json({ id: data.id, gridSize: MINES_GRID, mineCount, revealed: [], multiplier: 1.0 });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/mines/reveal", async (req, res) => {
  try {
    const { gameId, tile } = req.body;
    const { data: g, error } = await sb.from("mines_games").select("*").eq("id", gameId).eq("user_id", req.userId).single();
    if (error || !g || g.status !== "active") return res.status(400).json({ error: "bad game" });
    if (g.revealed.includes(tile)) return res.status(400).json({ error: "already revealed" });
    if (g.mines.includes(tile)) {
      await sb.from("mines_games").update({ status: "busted" }).eq("id", gameId);
      await logTx(req.userId, "bet", g.bet, "confirmed", { game: "mines", lost: true });
      return res.json({ busted: true, mines: g.mines });
    }
    const revealed = [...g.revealed, tile];
    const mult = +(Math.pow(MINES_MULT, revealed.length)).toFixed(2);
    const safeLeft = g.grid_size - g.mine_count;
    const cleared = revealed.length >= safeLeft;
    await sb.from("mines_games").update({
      revealed, multiplier: mult, status: cleared ? "cashed" : "active",
    }).eq("id", gameId);
    if (cleared) {
      const payout = Math.floor(g.bet * mult);
      await addBalance(req.userId, payout);
      await logTx(req.userId, "payout", payout, "confirmed", { game: "mines" });
      return res.json({ cleared: true, payout, multiplier: mult });
    }
    res.json({ revealed, multiplier: mult });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/mines/cashout", async (req, res) => {
  try {
    const { gameId } = req.body;
    const { data: g, error } = await sb.from("mines_games").select("*").eq("id", gameId).eq("user_id", req.userId).single();
    if (error || !g || g.status !== "active" || !g.revealed.length) return res.status(400).json({ error: "bad game" });
    const payout = Math.floor(g.bet * g.multiplier);
    await addBalance(req.userId, payout);
    await sb.from("mines_games").update({ status: "cashed" }).eq("id", gameId);
    await logTx(req.userId, "payout", payout, "confirmed", { game: "mines" });
    res.json({ payout, multiplier: g.multiplier });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── BALANCE ───────────────────────────────────────────
app.get("/api/balance", async (req, res) => {
  try {
    res.json({ robux: await getBalance(req.userId) });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── DEBUG KEY ─────────────────────────────────────────
app.get("/api/debug-key", async (req, res) => {
  try {
    const key = (process.env.RBX_OPEN_CLOUD_KEY || "").trim();
    const r = await fetch("https://apis.roblox.com/api-keys/v1/introspect", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ apiKey: key }),
    });
    const data = await r.json();
    res.json({ keyLength: key.length, keyStart: key.substring(0, 10), robloxResponse: data });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── HEALTH ────────────────────────────────────────────
app.get("/", (req, res) => res.json({ ok: true }));

app.listen(process.env.PORT || 3000, () => console.log("up"));
