// server/index.js — full backend, key cut to the real part
import express from "express";
import { createClient } from "@supabase/supabase-js";

const app = express();
app.use(express.json());

// ── Supabase ──────────────────────────────────────────
const sb = createClient(
  "https://viwguhwcqjygqghxskql.supabase.co",
  "sb_secret_ivxiJrM4R-IdLgdRW_PiaA_0ElsCt8r"
);

// ── Roblox ────────────────────────────────────────────
const RBX_API = "https://apis.roblox.com";
const RBX_KEY = "l8dWaGqqy0mmRw4NXjHYnLjPfM9ZON912ZXhxV46rfQATtOEZ"; // short key only
const UNIVERSE_ID = "10684488473";

// ── helpers ───────────────────────────────────────────
async function getBalance(userId) {
  const { data } = await sb.from("balances").select("robux").eq("user_id", userId).single();
  return data?.robux ?? 0;
}

async function addBalance(userId, delta) {
  const cur = await getBalance(userId);
  const next = cur + delta;
  if (next < 0) throw new Error("insufficient");
  await sb.from("balances").update({ robux: next, updated_at: new Date() }).eq("user_id", userId);
  return next;
}

async function logTx(userId, kind, robux, status, extra = {}) {
  await sb.from("transactions").insert({ user_id: userId, kind, robux, status, meta: extra });
}

// ── create a deposit pass (FormData, not JSON) ────────
async function createDepositPass(priceRobux, label) {
  const form = new FormData();
  form.append("name", `dep-${label}-${Date.now()}`);
  form.append("description", "deposit");
  form.append("price", String(priceRobux));
  form.append("isForSale", "true");

  const res = await fetch(
    `${RBX_API}/game-passes/v1/universes/${UNIVERSE_ID}/game-passes`,
    {
      method: "POST",
      headers: { "x-api-key": RBX_KEY },
      body: form,
    }
  );
  const text = await res.text();
  if (!res.ok) throw new Error(`pass create failed ${res.status}: ${text}`);
  return JSON.parse(text);
}

// ── DEPOSIT ───────────────────────────────────────────
app.post("/api/deposit", async (req, res) => {
  try {
    const { userId, gamePassId, robux } = req.body;
    const check = await fetch(
      `${RBX_API}/game-passes/v1/game-passes/${gamePassId}`,
      { headers: { "x-api-key": RBX_KEY } }
    );
    const pass = await check.json();
    if (!pass || pass.price !== robux) {
      return res.status(400).json({ error: "pass mismatch" });
    }
    await addBalance(userId, robux);
    await logTx(userId, "deposit", robux, "confirmed", { gamePassId });
    res.json({ ok: true, credited: robux });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── WITHDRAW ──────────────────────────────────────────
app.post("/api/withdraw", async (req, res) => {
  try {
    const { userId, robux } = req.body;
    const bal = await getBalance(userId);
    if (bal < robux) return res.status(400).json({ error: "insufficient" });

    const pass = await createDepositPass(robux, `wd-${userId}`);
    await addBalance(userId, -robux);
    await logTx(userId, "withdraw", robux, "pending", { gamePassId: pass.gamePassId });
    res.json({
      ok: true,
      gamePassId: pass.gamePassId,
      note: "stock account must buy this pass",
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── TOWERS ────────────────────────────────────────────
const TOWERS_ROWS = 8;
const TOWERS_COLS = 3;
const TOWERS_MULT = 1.32;

app.post("/api/towers/start", async (req, res) => {
  try {
    const { userId, bet } = req.body;
    const bal = await getBalance(userId);
    if (bal < bet) return res.status(400).json({ error: "insufficient" });
    await addBalance(userId, -bet);

    const { data } = await sb.from("towers_games").insert({
      user_id: userId,
      bet,
      rows_total: TOWERS_ROWS,
      rows_cleared: 0,
      mine_col: Math.floor(Math.random() * TOWERS_COLS),
      multiplier: 1.0,
      status: "active",
    }).select().single();

    res.json({ id: data.id, rowsCleared: 0, multiplier: 1.0 });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/towers/pick", async (req, res) => {
  try {
    const { userId, gameId, col } = req.body;
    const { data: g } = await sb.from("towers_games").select("*").eq("id", gameId).eq("user_id", userId).single();
    if (!g || g.status !== "active") return res.status(400).json({ error: "bad game" });

    if (col === g.mine_col) {
      await sb.from("towers_games").update({ status: "busted" }).eq("id", gameId);
      await logTx(userId, "bet", g.bet, "confirmed", { game: "towers", lost: true });
      return res.json({ busted: true, lost: g.bet });
    }

    const cleared = g.rows_cleared + 1;
    const mult = +(Math.pow(TOWERS_MULT, cleared)).toFixed(2);
    const cashed = cleared >= TOWERS_ROWS;

    await sb.from("towers_games").update({
      rows_cleared: cleared,
      multiplier: mult,
      mine_col: Math.floor(Math.random() * TOWERS_COLS),
      status: cashed ? "cashed" : "active",
    }).eq("id", gameId);

    if (cashed) {
      const payout = Math.floor(g.bet * mult);
      await addBalance(userId, payout);
      await logTx(userId, "payout", payout, "confirmed", { game: "towers" });
      return res.json({ cashed: true, payout, multiplier: mult });
    }
    res.json({ rowsCleared: cleared, multiplier: mult });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/towers/cashout", async (req, res) => {
  try {
    const { userId, gameId } = req.body;
    const { data: g } = await sb.from("towers_games").select("*").eq("id", gameId).eq("user_id", userId).single();
    if (!g || g.status !== "active" || g.rows_cleared === 0) {
      return res.status(400).json({ error: "bad game" });
    }
    const payout = Math.floor(g.bet * g.multiplier);
    await addBalance(userId, payout);
    await sb.from("towers_games").update({ status: "cashed" }).eq("id", gameId);
    await logTx(userId, "payout", payout, "confirmed", { game: "towers" });
    res.json({ payout, multiplier: g.multiplier });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── MINES ─────────────────────────────────────────────
const MINES_GRID = 25;
const MINES_MULT = 1.15;

function makeMines(count) {
  const set = new Set();
  while (set.size < count) set.add(Math.floor(Math.random() * MINES_GRID));
  return [...set];
}

app.post("/api/mines/start", async (req, res) => {
  try {
    const { userId, bet, mineCount = 3 } = req.body;
    const bal = await getBalance(userId);
    if (bal < bet) return res.status(400).json({ error: "insufficient" });
    await addBalance(userId, -bet);

    const { data } = await sb.from("mines_games").insert({
      user_id: userId,
      bet,
      grid_size: MINES_GRID,
      mine_count: mineCount,
      revealed: [],
      mines: makeMines(mineCount),
      multiplier: 1.0,
      status: "active",
    }).select().single();

    res.json({ id: data.id, gridSize: MINES_GRID, mineCount, revealed: [], multiplier: 1.0 });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/mines/reveal", async (req, res) => {
  try {
    const { userId, gameId, tile } = req.body;
    const { data: g } = await sb.from("mines_games").select("*").eq("id", gameId).eq("user_id", userId).single();
    if (!g || g.status !== "active") return res.status(400).json({ error: "bad game" });
    if (g.revealed.includes(tile)) return res.status(400).json({ error: "already revealed" });

    if (g.mines.includes(tile)) {
      await sb.from("mines_games").update({ status: "busted" }).eq("id", gameId);
      await logTx(userId, "bet", g.bet, "confirmed", { game: "mines", lost: true });
      return res.json({ busted: true, mines: g.mines });
    }

    const revealed = [...g.revealed, tile];
    const mult = +(Math.pow(MINES_MULT, revealed.length)).toFixed(2);
    const safeLeft = g.grid_size - g.mine_count;
    const cleared = revealed.length >= safeLeft;

    await sb.from("mines_games").update({
      revealed,
      multiplier: mult,
      status: cleared ? "cashed" : "active",
    }).eq("id", gameId);

    if (cleared) {
      const payout = Math.floor(g.bet * mult);
      await addBalance(userId, payout);
      await logTx(userId, "payout", payout, "confirmed", { game: "mines" });
      return res.json({ cleared: true, payout, multiplier: mult });
    }
    res.json({ revealed, multiplier: mult });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/mines/cashout", async (req, res) => {
  try {
    const { userId, gameId } = req.body;
    const { data: g } = await sb.from("mines_games").select("*").eq("id", gameId).eq("user_id", userId).single();
    if (!g || g.status !== "active" || !g.revealed.length) {
      return res.status(400).json({ error: "bad game" });
    }
    const payout = Math.floor(g.bet * g.multiplier);
    await addBalance(userId, payout);
    await sb.from("mines_games").update({ status: "cashed" }).eq("id", gameId);
    await logTx(userId, "payout", payout, "confirmed", { game: "mines" });
    res.json({ payout, multiplier: g.multiplier });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── balance check ─────────────────────────────────────
app.get("/api/balance/:userId", async (req, res) => {
  try {
    res.json({ robux: await getBalance(req.params.userId) });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.listen(process.env.PORT || 3000, () => console.log("up"));