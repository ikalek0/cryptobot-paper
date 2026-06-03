// ─── DATABASE MODULE ─────────────────────────────────────────────────────────
// Usa PostgreSQL si está disponible (Railway), sino guarda en disco (local).
// Circuit breaker: si PG falla una vez (DNS, timeout, conexión cerrada), queda
// DESACTIVADO hasta el próximo restart — evita spam de reintentos en el log.
"use strict";

const fs   = require("fs");
const path = require("path");

const DATABASE_URL = process.env.DATABASE_URL || "";
const STATE_FILE   = path.join(__dirname, "../data/state.json");

function _stateFile(key) {
  if (key === "paper_main") return STATE_FILE;
  return path.join(__dirname, "../data", `state_${key.replace(/[^a-z0-9_]/gi, "_")}.json`);
}

// Hosts conocidos como muertos: bail out sin esperar al timeout de DNS
const DEAD_HOSTS = ["railway.internal", "railway.app"];

// ── PostgreSQL client (lazy load + circuit breaker) ──────────────────────────
let pgClient        = null;
let pgDisabled      = false; // true tras el primer fallo — no reintentar
let pgMessageLogged = false; // garantiza que el aviso sólo se loguea una vez

function disablePg(reason) {
  pgDisabled = true;
  pgClient = null;
  if (!pgMessageLogged) {
    console.log(`[DB] PostgreSQL desactivado — usando disco. Motivo: ${reason}`);
    pgMessageLogged = true;
  }
}

async function getClient() {
  if (pgDisabled) return null;
  if (pgClient)   return pgClient;

  if (!DATABASE_URL) {
    disablePg("DATABASE_URL no configurada");
    return null;
  }
  if (DEAD_HOSTS.some(h => DATABASE_URL.includes(h))) {
    disablePg("DATABASE_URL apunta a host abandonado (Railway)");
    return null;
  }

  try {
    const { Client } = require("pg");
    pgClient = new Client({ connectionString: DATABASE_URL, ssl: { rejectUnauthorized: false } });
    await pgClient.connect();
    // Crear tabla si no existe
    await pgClient.query(`
      CREATE TABLE IF NOT EXISTS bot_state (
        key   TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        ts    TIMESTAMP DEFAULT NOW()
      )
    `);
    console.log("[DB] PostgreSQL conectado ✓");
    return pgClient;
  } catch(e) {
    disablePg(`connect falló: ${e.message}`);
    return null;
  }
}

// ── SAVE ─────────────────────────────────────────────────────────────────────
async function saveState(state, key = "paper_main") {
  const json = JSON.stringify(state);
  try {
    const client = await getClient();
    if (client) {
      await client.query(
        `INSERT INTO bot_state (key, value, ts) VALUES ($1, $2, NOW())
         ON CONFLICT (key) DO UPDATE SET value = $2, ts = NOW()`,
        [key, json]
      );
      return;
    }
  } catch(e) {
    disablePg(`saveState query falló: ${e.message}`);
  }
  // Fallback a disco
  const file = _stateFile(key);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, json, "utf8");
}

// ── LOAD ─────────────────────────────────────────────────────────────────────
async function loadState(key = "paper_main") {
  try {
    const client = await getClient();
    if (client) {
      const res = await client.query(`SELECT value FROM bot_state WHERE key = $1`, [key]);
      if (res.rows.length > 0) {
        console.log(`[DB] Estado cargado desde PostgreSQL ✓ (key:${key})`);
        return JSON.parse(res.rows[0].value);
      }
    }
  } catch(e) {
    disablePg(`loadState query falló: ${e.message}`);
  }
  // Fallback a disco
  const file = _stateFile(key);
  if (fs.existsSync(file)) {
    try {
      console.log(`[DB] Estado cargado desde disco ✓ (key:${key})`);
      return JSON.parse(fs.readFileSync(file, "utf8"));
    } catch(e) {}
  }
  return null;
}

// ── DELETE ────────────────────────────────────────────────────────────────────
async function deleteState(key = "paper_main") {
  try {
    const client = await getClient();
    if (client) await client.query(`DELETE FROM bot_state WHERE key = $1`, [key]);
  } catch(e) { disablePg(`deleteState query falló: ${e.message}`); }
  const file = _stateFile(key);
  if (fs.existsSync(file)) fs.unlinkSync(file);
}

module.exports = { saveState, loadState, deleteState, getClient };
