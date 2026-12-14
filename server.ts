import { readdir, stat, mkdir, unlink, appendFile } from "node:fs/promises";
import { existsSync, unlinkSync, statSync, cpSync, readFileSync, mkdirSync, renameSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { randomBytes, randomUUID, createHmac } from "node:crypto";
import type { AgentKind } from "./agents";

// v1.0.101 copies server.ts but neither of these files. Install them from the
// checkout pulled by that updater before loading agents or starting post-setup.
const agentsPath = join(import.meta.dir, "agents.ts");
const archiveExporterPath = join(import.meta.dir, "tools", "export-transcripts.ts");
for (const path of [archiveExporterPath, agentsPath]) {
  if (existsSync(path)) continue;
  const repo = readFileSync(join(import.meta.dir, "repo-path.txt"), "utf8").trim();
  const source = path === agentsPath ? join(repo, "agents.ts") : join(repo, "tools", "export-transcripts.ts");
  mkdirSync(dirname(path), { recursive: true });
  const staged = path + "." + randomUUID() + ".tmp";
  cpSync(source, staged);
  renameSync(staged, path);
}
const {
  AGENTS,
  loadSessionAgents,
  getSessionAgent,
  getSessionAgentState,
  getStandaloneSessions,
  forgetSessionAgent,
  setSessionAgentState,
  rememberAgentResume,
  prepareAgentResume,
  resetSessionAgentToClaude,
  isValidAgent,
  findLiveExternalProcs,
  verifyExternalTty,
  readExternalMessages,
  readExternalActivity,
  switchAgentInTerminal,
  switchKimiModel,
  switchCodexModel,
  getAgentModels,
  getKimiSessionModel,
  getKimiSessionInfo,
  getCodexSessionInfo,
  recordAgentEvent,
  getClaudeEvents,
  agentLaunchCommand,
  automationAllowedIn,
  checkAgentExecutable,
  waitForAgentProcess,
  observedAgentAutomation,
  ensureAgentsMd,
  syncSessionArchive,
  newSessionArchiveMarker,
  rememberAgyTranscript,
  sendKimiStartupPrompt,
  prepareKimiChatInput,
} = await import(agentsPath) as typeof import("./agents");

loadSessionAgents();

const PROJECTS_DIR = join(homedir(), ".claude", "projects");
const UPLOAD_DIR = "/tmp/cc-dashboard";
const UPLOAD_MAX_AGE_MS = 24 * 60 * 60 * 1000;
await mkdir(UPLOAD_DIR, { recursive: true });

async function cleanupOldUploads(): Promise<void> {
  // Чистим ТОЛЬКО реально временные файлы:
  //   voice-*.webm / voice-*.wav — голосовые записи и их конверсии (одноразовые, для whisper)
  //   whisper-*/ — временные директории whisper (промежуточные txt/wav)
  // Всё остальное (документы, картинки, .md с ТЗ и т.п. что Claude или юзер положил в /tmp
  // для последующего открытия из чата через кнопку «в Finder») — НЕ трогаем никогда.
  // Раньше удаляли ВСЁ старше 24ч → юзер жаловался что файлы из чатов пропадают.
  try {
    const now = Date.now();
    const files = await readdir(UPLOAD_DIR);
    await Promise.all(files.map(async f => {
      const isTemp = /^voice-[a-f0-9]+\.(webm|wav)$/i.test(f) || /^whisper-[a-f0-9]+$/i.test(f);
      if (!isTemp) return;
      const p = join(UPLOAD_DIR, f);
      try {
        const s = await stat(p);
        if (now - s.mtimeMs > UPLOAD_MAX_AGE_MS) {
          if (s.isDirectory()) {
            // recursive delete для whisper-<tag>/ директорий
            await Bun.$`rm -rf ${p}`.quiet().nothrow();
          } else {
            await unlink(p);
          }
        }
      } catch {}
    }));
  } catch {}
}
cleanupOldUploads();
setInterval(cleanupOldUploads, 60 * 60 * 1000);

// Раз в час переписка каждой именованной сессии выгружается в md рядом с её CLAUDE.md
// (<папка>/_история_сессии/<название>.md) + симлинк AGENTS.md для Codex — чтобы чат можно
// было перенести в другой агент и чтобы переписка пережила чистку jsonl.
// Отдельным процессом: парсинг сотен мегабайт jsonl не должен держать event loop.
let transcriptsRunning = false;
async function exportTranscripts(only?: string) {
  if (transcriptsRunning) return;
  let script = join(import.meta.dir, "tools", "export-transcripts.ts");
  try {
    const repo = (await Bun.file(join(homedir(), ".cc-dashboard", "repo-path.txt")).text()).trim();
    if (repo && existsSync(join(repo, "tools", "export-transcripts.ts"))) script = join(repo, "tools", "export-transcripts.ts");
  } catch {}
  if (!existsSync(script)) return;
  transcriptsRunning = true;
  try {
    const proc = Bun.spawn([process.execPath, "run", script, ...(only ? ["--only", only] : [])], { stdout: "pipe", stderr: "pipe" });
    const timer = setTimeout(() => { try { proc.kill(); } catch {} }, 5 * 60 * 1000);
    const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    await proc.exited;
    clearTimeout(timer);
    const n = out.split("\n").filter(l => l.startsWith("ok ")).length;
    if (!only) console.log(`[transcripts] выгружено ${n} сессий${proc.exitCode ? `, код ${proc.exitCode}` : ""}`);
    if (err.trim()) console.error(`[transcripts] ${err.trim().slice(0, 500)}`);
  } catch (e) {
    console.error("[transcripts]", e);
  } finally { transcriptsRunning = false; }
}
setTimeout(exportTranscripts, 2 * 60 * 1000);
setInterval(exportTranscripts, 60 * 60 * 1000);

// «Живые» сессии — их переписка обновляется через минуту после изменения, а не раз в час:
// для них держим запасного агента (DeepSeek Harness, Codex), который должен в любой момент
// подхватить работу, если Claude недоступен. Список названий — ~/.cc-dashboard/live-export.json,
// например ["Финансы и планы"] или ["*"] — все сессии (проверка — stat нескольких файлов, дёшево). jsonl сессии берутся из индекса, который пишет полный прогон.
const LIVE_EXPORT_FILE = join(homedir(), ".cc-dashboard", "live-export.json");
const TRANSCRIPTS_INDEX = join(homedir(), ".cc-dashboard", "transcripts-index.json");
const liveExportedAt = new Map<string, number>();
setInterval(async () => {
  try {
    if (!existsSync(LIVE_EXPORT_FILE) || !existsSync(TRANSCRIPTS_INDEX)) return;
    const titles = JSON.parse(readFileSync(LIVE_EXPORT_FILE, "utf8")) as string[];
    const index = JSON.parse(readFileSync(TRANSCRIPTS_INDEX, "utf8")) as Record<string, string[]>;
    // "*" — все сессии из индекса
    const list = Array.isArray(titles) ? (titles.includes("*") ? Object.keys(index) : titles) : [];
    for (const title of list) {
      let mtime = 0;
      for (const p of index[title] || []) { try { mtime = Math.max(mtime, statSync(p).mtimeMs); } catch {} }
      if (!mtime || mtime <= (liveExportedAt.get(title) ?? 0)) continue;
      await exportTranscripts(title);
      liveExportedAt.set(title, mtime);
    }
  } catch (e) { console.error("[transcripts-live]", e); }
}, 60 * 1000);
// FRESH_MS: сессии свежее этого показываются в welcome-grid. Раньше было 24 часа,
// из-за чего сессии которые «пожили» пару дней и упали или были усыплены — исчезали
// с welcome-grid и уходили в архив («Сессии из Claude.app»). Юзер жаловался «не усыплял,
// а они пропали». 7 дней покрывает нормальный workflow — сессии не пропадают неделю.
const FRESH_MS = 7 * 24 * 60 * 60 * 1000;
const ORPHAN_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const PORT = parseInt(process.env.PORT ?? "8787");
const SELF_SESSION_ID_ENV = (process.env.CLAUDE_SESSION_ID ?? "").trim();

async function detectSelfFromProcessTree(): Promise<string> {
  let pid = process.pid;
  for (let i = 0; i < 15; i++) {
    let ppidStr = "";
    try { ppidStr = (await sh("ps", ["-o", "ppid=", "-p", String(pid)])).trim(); } catch {}
    const ppid = parseInt(ppidStr);
    if (!Number.isFinite(ppid) || ppid <= 1) break;
    let comm = "";
    try { comm = (await sh("ps", ["-o", "comm=", "-p", String(ppid)])).trim(); } catch {}
    if (comm === "claude") {
      try {
        const fp = join(homedir(), ".claude", "sessions", `${ppid}.json`);
        const data = await Bun.file(fp).json();
        if (typeof data?.sessionId === "string") return data.sessionId;
      } catch {}
      return "";
    }
    pid = ppid;
  }
  return "";
}

const SELF_SESSION_AT_STARTUP = SELF_SESSION_ID_ENV || await detectSelfFromProcessTree();
console.log("Self session:", SELF_SESSION_AT_STARTUP || "(not detected — отправка не блокируется)");

async function getSelfSessionId(): Promise<string> {
  return SELF_SESSION_AT_STARTUP;
}

type Status = "thinking" | "tool" | "waiting" | "idle" | "unknown" | "attention";

interface Session {
  pid: number;
  sessionId: string;
  title: string | null;
  cwd: string;
  cwdLabel: string;
  tty: string | null;
  isDesktop: boolean;
  isSelf: boolean;
  status: Status;
  lastActivity: string;
  lastActivityRel: string;
  busySince?: string;
  activityDetail?: string;
  inputTokens?: number;
  limitHit?: boolean;
  limitResetAt?: string;
  isMain?: boolean;
  hasOpenQuestion?: boolean;
  openQuestion?: any;  // see OpenQuestion type below — declared later, so use 'any' here to avoid forward-ref
  model?: string;      // напр. "claude-opus-5" — модель которая обрабатывала последнее сообщение
  effort?: string;     // thinking effort (напр. "low" | "high" | "max") для Kimi
  agent?: AgentKind;   // активный CLI-агент в сессии ("claude" по умолчанию, или "kimi" / "agy" / "codex")
  automation?: "pending" | "active" | "manual";
  // kid-dash интеграция: для сессий kid-dash (cwd содержит ~/.kid-dash/ или ~/Documents/клод/kid-dash/)
  // показываем баннер «ребёнок на уроке» и блокируем композер, пока child_active.
  kidDash?: { isChildChat: boolean; isBlocked: boolean; currentSubject: string | null; expectedEnd: string | null };
}

interface SessionMeta {
  jsonlPath: string;
  title?: string | null;
  tty: string | null;
  cwd: string;
  pid: number;
}

const sessionMeta = new Map<string, SessionMeta>();

let archivingSessions = false;
setInterval(async () => {
  if (archivingSessions) return;
  archivingSessions = true;
  try {
    for (const [sid, meta] of sessionMeta) {
      if (!/^[0-9a-f-]{36}$/i.test(sid) || !meta.title || !meta.cwd.startsWith("/") || meta.pid < 1) continue;
      try { await syncSessionArchive(sid, meta.title, meta.cwd, meta.jsonlPath); }
      catch (error) { console.warn("[archive]", sid.slice(0, 8), error instanceof Error ? error.message : String(error)); }
    }
  } finally { archivingSessions = false; }
}, 60_000);

// Последняя модель, реально виденная в jsonl каждой сессии. Нужен, потому что окно
// чтения readStatus фиксированное — ответ с полем model может выпасть за его край,
// и без кэша label в UI мерцал между реальной моделью и /model-оверрайдом.
const lastKnownModel = new Map<string, { model: string; at: number }>();

// Проверяет, что tty из sessionMeta всё ещё принадлежит процессу ИМЕННО этой сессии.
//
// Зачем: sessionMeta живёт в памяти и не чистится. Сессия могла переехать на другой tty
// (усыпили-разбудили, перенесли вкладку между окнами iTerm, процесс упал и поднялся),
// а в meta остался старый. Тогда /send печатает текст в ЧУЖУЮ вкладку — сообщение уходит
// не в тот чат. Реальный случай 25.09.2026: «/model claude-opus-5» для кассы парковки
// (ttys004) улетел на ttys002, где сессия была неделю назад.
//
// Возвращает актуальный tty (обновив meta) или null, если живого процесса нет.
async function verifiedTty(sid: string): Promise<string | null> {
  const meta = sessionMeta.get(sid);
  if (!meta) return null;
  if (getSessionAgent(sid) !== "claude") {
    const extTty = await verifyExternalTty(sid);
    if (extTty) {
      sessionMeta.set(sid, { ...meta, tty: extTty });
      return extTty;
    }
    return null;
  }
  // Быстрый путь: pid из meta жив и сидит на том же tty — meta актуальна.
  if (meta.pid > 0 && meta.tty) {
    try {
      const cur = (await sh("ps", ["-o", "tty=", "-p", String(meta.pid)])).trim();
      if (cur && cur !== "??" && cur === meta.tty) return meta.tty;
    } catch {}
  }
  // Медленный путь: ищем живой claude-процесс этой сессии заново.
  const pids = await gatherPidInfos();
  const hit = pids.find(p => p.sessionId === sid || p.resumeSid === sid);
  if (hit?.tty) {
    if (hit.tty !== meta.tty) {
      console.log(`[tty-refresh] sid=${sid.slice(0, 8)} ${meta.tty ?? "(нет)"} → ${hit.tty} (meta устарела)`);
    }
    sessionMeta.set(sid, { ...meta, tty: hit.tty, pid: hit.pid });
    return hit.tty;
  }
  console.log(`[tty-refresh] sid=${sid.slice(0, 8)} живого процесса нет — отправка отменена`);
  return null;
}

async function sh(cmd: string, args: string[]): Promise<string> {
  const proc = Bun.spawn([cmd, ...args], { stdout: "pipe", stderr: "ignore" });
  const out = await new Response(proc.stdout).text();
  await proc.exited;
  return out;
}

async function shWithInput(cmd: string, args: string[], input: string): Promise<{ stdout: string; code: number }> {
  const proc = Bun.spawn([cmd, ...args], { stdout: "pipe", stderr: "pipe", stdin: "pipe" });
  proc.stdin.write(input);
  proc.stdin.end();
  const out = await new Response(proc.stdout).text();
  const code = await proc.exited;
  return { stdout: out, code };
}

async function findClaudePids(): Promise<number[]> {
  // Исключаем `claude --print` — это subagent'ы Task tool, короткоживущие headless-процессы.
  // Они пишут jsonl'ы с ai-title в первой записи (фильтруются в isHeadlessOrSidechain),
  // но как pids сами попадали в pidInfos → stub-cards с бейджем "desktop" и argv0 типа "claude-43".
  // Sticky-cache держал такие карточки ещё 30 сек после смерти subagent'а. Юзер жаловался что
  // "две desktop-вкладки появляются во время анализа цен".
  const out = await sh("pgrep", ["-x", "claude"]);
  const pids = out.split("\n").map(s => parseInt(s.trim())).filter(n => Number.isFinite(n));
  const result: number[] = [];
  await Promise.all(pids.map(async pid => {
    const cmd = await sh("ps", ["-o", "command=", "-p", String(pid)]).catch(() => "");
    if (!/--print\b/.test(cmd)) result.push(pid);
  }));
  return result;
}

async function pidInfo(pid: number): Promise<{ cwd: string | null; tty: string | null; ppidComm: string; resumeSid: string }> {
  const lsofOut = await sh("lsof", ["-p", String(pid), "-Fn", "-a", "-d", "cwd"]);
  const cwd = lsofOut.match(/^n(.+)$/m)?.[1] ?? null;

  const psOut = await sh("ps", ["-o", "tty=,ppid=", "-p", String(pid)]);
  const m = psOut.trim().match(/^(\S+)\s+(\d+)$/);
  let tty: string | null = null;
  let ppidComm = "";
  if (m) {
    tty = m[1] === "??" ? null : m[1];
    const ppid = m[2];
    ppidComm = (await sh("ps", ["-o", "comm=", "-p", ppid])).trim();
  }
  // `claude --resume <sid>` создаёт новый внутренний sessionId в ~/.claude/sessions/<pid>.json,
  // но jsonl продолжает писаться под РЕЗЮМЕ-сидом. Без этого fallback'а pid не привязывается к jsonl,
  // и сессия показывается в дашборде без tty (нельзя слать сообщения).
  const cmdOut = await sh("ps", ["-o", "command=", "-p", String(pid)]).catch(() => "");
  const resumeSid = cmdOut.match(/--resume\s+([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i)?.[1] ?? "";
  return { cwd, tty, ppidComm, resumeSid };
}

function relTime(iso: string): string {
  const ms = Date.now() - new Date(iso).getTime();
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h`;
  return `${Math.floor(h / 24)}d`;
}

const headlessCache = new Map<string, boolean>();
async function isHeadlessOrSidechain(jsonlPath: string): Promise<boolean> {
  if (headlessCache.has(jsonlPath)) return headlessCache.get(jsonlPath)!;
  let res = false;
  try {
    const head = await Bun.file(jsonlPath).slice(0, 4096).text();
    for (const line of head.split("\n").slice(0, 10)) {
      if (!line.trim().startsWith("{")) continue;
      try {
        const rec = JSON.parse(line);
        if (rec.isSidechain === true) { res = true; break; }
        // queue-operation в первой записи — это Claude.app сессия. По умолчанию считаем
        // её headless (без Terminal-вкладки → нечего показывать). НО snapshot loop отдельно
        // проверит, есть ли для неё живой `claude --resume` процесс — если да, не пропустит.
        if (rec.type === "queue-operation") { res = true; break; }
        // ai-title — маркер короткоживущих Task-subagent сессий (Claude Code запускает
        // такую при `Task` tool или auto-summarize). У них нет tty, нет живого resume-pid,
        // и они не должны заполнять welcome-grid как отдельные карточки — это фоновая
        // техническая работа parent-чата.
        if (rec.type === "ai-title") { res = true; break; }
      } catch {}
    }
  } catch {}
  headlessCache.set(jsonlPath, res);
  return res;
}

async function readTail(path: string, bytes = 64 * 1024): Promise<string> {
  const file = Bun.file(path);
  const size = file.size;
  const start = Math.max(0, size - bytes);
  return await file.slice(start, size).text();
}

async function readHead(path: string, bytes = 32 * 1024): Promise<string> {
  const file = Bun.file(path);
  return await file.slice(0, Math.min(bytes, file.size)).text();
}

function stripNoise(text: string): string {
  return text
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "")
    .replace(/<user-prompt-submit-hook>[\s\S]*?<\/user-prompt-submit-hook>/g, "")
    .replace(/<local-command-caveat>[\s\S]*?<\/local-command-caveat>/g, "")
    .replace(/<command-name>[\s\S]*?<\/command-name>/g, "")
    .replace(/<command-message>[\s\S]*?<\/command-message>/g, "")
    .replace(/<command-args>[\s\S]*?<\/command-args>/g, "")
    .replace(/<local-command-stdout>[\s\S]*?<\/local-command-stdout>/g, "")
    .trim();
}

function extractCustomTitle(text: string): string | null {
  const lines = text.split("\n").filter(l => l.trim().startsWith("{"));
  let latest: string | null = null;
  for (const line of lines) {
    let rec: any;
    try { rec = JSON.parse(line); } catch { continue; }
    if (typeof rec.customTitle === "string" && rec.customTitle.trim()) {
      latest = rec.customTitle.trim();
    }
  }
  if (!latest) return null;
  let title = latest.replace(/\s+/g, " ");
  if (title.length > 80) title = title.slice(0, 80) + "…";
  return title;
}

async function getTitle(jsonlPath: string): Promise<string | null> {
  // /rename appends customTitle to the end; /title used at session start lives near the head.
  // Check tail first (most recent rename wins), then head as fallback.
  const tail = await readTail(jsonlPath, 64 * 1024);
  const fromTail = extractCustomTitle(tail);
  if (fromTail) return fromTail;
  const head = await readHead(jsonlPath, 32 * 1024);
  return extractCustomTitle(head);
}

const titleCache = new Map<string, { title: string | null; probedAt: number }>();
const TITLE_NULL_RECHECK_MS = 10_000;
const TITLE_VALUE_RECHECK_MS = 60_000;

// Оверрайд модели per-session: когда дашборд сам отправил /model X, мы знаем что юзер выбрал —
// показываем это сразу, не дожидаясь нового assistant-ответа (в jsonl model виден только на
// ответах claude, а /model — локальная команда без ответа). Оверрайд действует пока не придёт
// свежий assistant-record с моделью (at сравнивается с lastActivity сессии).
// alias-таблица «/model <alias>» → полный modelId (совпадает с MODELS на клиенте).
const MODEL_ALIAS_TO_ID: Record<string, string> = {
  "opus": "claude-opus-5",
  "claude-opus-5": "claude-opus-5",
  "claude-opus-4-8": "claude-opus-4-8",
  "claude-opus-4-7": "claude-opus-4-7",
  "sonnet": "claude-sonnet-5",
  "claude-sonnet-5": "claude-sonnet-5",
  "claude-sonnet-4-6": "claude-sonnet-4-6",
  "fable": "claude-fable-5",
  "claude-fable-5": "claude-fable-5",
  "haiku": "claude-haiku-4-5-20251001",
  "claude-haiku-4-5-20251001": "claude-haiku-4-5-20251001",
};
// Persistent: переживает рестарт дашборда (иначе после деплоя label врёт — показывает
// старую модель из jsonl, ведь новых ответов ещё не было). Плюс используется при
// restore/wake, чтобы поднять сессию с той же моделью (без --model claude берёт дефолт
// из settings.json и выбор юзера теряется).
const SESSION_MODELS_FILE = join(homedir(), ".cc-dashboard", "session-models.json");
const sessionModelOverride = new Map<string, { model: string; at: number }>();
try {
  const data = await Bun.file(SESSION_MODELS_FILE).json();
  if (data && typeof data === "object") {
    for (const [sid, v] of Object.entries(data as Record<string, any>)) {
      if (v && typeof v.model === "string") {
        sessionModelOverride.set(sid, { model: v.model, at: typeof v.at === "number" ? v.at : 0 });
      }
    }
  }
} catch {}
async function saveSessionModels() {
  try {
    const obj: Record<string, { model: string; at: number }> = {};
    for (const [k, v] of sessionModelOverride) obj[k] = v;
    await Bun.write(SESSION_MODELS_FILE, JSON.stringify(obj, null, 2));
  } catch {}
}

// === Динамический список моделей ===
// Источник истины — сам бинарник claude: он валидирует --model, значит знает все
// поддерживаемые ID. Достаём через `strings`, фильтруем мусор (снапшот-даты, -v1, -fast,
// .md-файлы), кэшируем до смены mtime бинарника. Так при обновлении Claude Code новые
// модели (Fable 5.1, Opus 6…) появляются в dropdown сами, без релиза дашборда.
const MODEL_FAMILY_ORDER = ["opus", "sonnet", "fable", "haiku"];
const FALLBACK_MODELS = [
  "claude-opus-5", "claude-opus-4-8", "claude-opus-4-7",
  "claude-sonnet-5", "claude-sonnet-4-6",
  "claude-fable-5",
  "claude-haiku-4-5",
];
let modelsCache: { models: string[]; binMtime: number; at: number } | null = null;

function modelSortKey(id: string): [number, number, number] {
  const m = id.match(/^claude-([a-z]+)-(\d+)(?:-(\d+))?$/);
  if (!m) return [99, 0, 0];
  const famIdx = MODEL_FAMILY_ORDER.indexOf(m[1]);
  return [famIdx < 0 ? 98 : famIdx, -parseInt(m[2], 10), -(m[3] ? parseInt(m[3], 10) : 0)];
}

async function discoverModels(): Promise<string[]> {
  try {
    // Резолвим symlink ~/.local/bin/claude → versions/<ver>
    // which зависит от PATH, а у LaunchAgent он урезан: ~/.local/bin в него не входит,
    // claude не находился, и список молча падал в FALLBACK_MODELS — новые модели
    // в переключателе не появлялись никогда. Поэтому при пустом which проверяем
    // известные места установки напрямую.
    let whichOut = "";
    try { whichOut = (await sh("which", ["claude"])).trim(); } catch {}
    if (!whichOut) {
      for (const cand of [
        join(homedir(), ".local", "bin", "claude"),
        "/opt/homebrew/bin/claude",
        "/usr/local/bin/claude",
      ]) {
        if (await stat(cand).then(() => true).catch(() => false)) { whichOut = cand; break; }
      }
    }
    if (!whichOut) return FALLBACK_MODELS;
    let binPath = whichOut;
    try {
      const rl = (await sh("readlink", ["-f", whichOut])).trim();
      if (rl) binPath = rl;
    } catch {}
    const st = await stat(binPath).catch(() => null);
    if (!st) return FALLBACK_MODELS;
    if (modelsCache && modelsCache.binMtime === st.mtimeMs) return modelsCache.models;

    const proc = Bun.spawn(["strings", binPath], { stdout: "pipe", stderr: "ignore" });
    const out = await new Response(proc.stdout).text();
    await proc.exited;
    const found = new Set<string>();
    for (const line of out.split("\n")) {
      const s = line.trim();
      // Только «чистые» алиасы: claude-<family>-<N> или claude-<family>-<N>-<M>.
      // Отсекает снапшоты (claude-opus-4-20250514), -v1, -fast, .md и прочий мусор.
      if (!/^claude-(opus|sonnet|haiku|fable)-\d+(-\d+)?$/.test(s)) continue;
      // Снапшот-дата в последней группе (8 цифр) — не алиас
      if (/-\d{8}$/.test(s)) continue;
      // claude-opus-4-0 дублирует claude-opus-4 — оставляем только короткую форму
      if (/-0$/.test(s)) continue;
      found.add(s);
    }
    if (found.size === 0) return FALLBACK_MODELS;
    const models = [...found].sort((a, b) => {
      const ka = modelSortKey(a), kb = modelSortKey(b);
      return ka[0] - kb[0] || ka[1] - kb[1] || ka[2] - kb[2];
    });
    modelsCache = { models, binMtime: st.mtimeMs, at: Date.now() };
    console.log(`[models] обнаружено ${models.length} моделей в ${binPath.split("/").pop()}`);
    return models;
  } catch (e) {
    console.error("[models] discover failed:", e);
    return FALLBACK_MODELS;
  }
}

let tabTitlesCache: { titles: Map<string, string>; at: number } | null = null;
const TAB_TITLES_TTL_MS = 5_000;

const TAB_TITLES_SCRIPT = `
set out to ""
try
  tell application "iTerm"
    if it is running then
      repeat with w in windows
        repeat with t in tabs of w
          repeat with s in sessions of t
            try
              set out to out & (tty of s) & "|" & (name of s) & linefeed
            end try
          end repeat
        end repeat
      end repeat
    end if
  end tell
end try
try
  tell application "Terminal"
    if it is running then
      repeat with w in windows
        repeat with t in tabs of w
          try
            set tname to ""
            try
              set tname to custom title of t
            end try
            if tname is "" then set tname to name of t
            set out to out & (tty of t) & "|" & tname & linefeed
          end try
        end repeat
      end repeat
    end if
  end tell
end try
return out
`;

function cleanTabTitle(t: string): string {
  // Strip leading status markers (e.g. "✳ ", "⠂ ") and any non-alphanumeric prefix
  return t.replace(/^[^\p{L}\p{N}]+/u, "").trim();
}

function isUsefulTabTitle(t: string): boolean {
  if (!t) return false;
  // Filter out generic Terminal.app auto-names like "ea — -bash — 80×24"
  if (/\s\d+×\d+\s*$/.test(t)) return false;
  if (/^-?bash$/.test(t) || /^-?zsh$/.test(t)) return false;
  return true;
}

async function getTabTitles(): Promise<Map<string, string>> {
  const now = Date.now();
  if (tabTitlesCache && now - tabTitlesCache.at < TAB_TITLES_TTL_MS) {
    return tabTitlesCache.titles;
  }
  const titles = new Map<string, string>();
  try {
    const proc = Bun.spawn(["osascript", "-e", TAB_TITLES_SCRIPT], { stdout: "pipe", stderr: "ignore" });
    const out = await new Response(proc.stdout).text();
    await proc.exited;
    for (const raw of out.split("\n")) {
      const line = raw.trim();
      const idx = line.indexOf("|");
      if (idx < 0) continue;
      const ttyPath = line.slice(0, idx);
      const rawTitle = line.slice(idx + 1);
      const clean = cleanTabTitle(rawTitle);
      if (!ttyPath || !isUsefulTabTitle(clean)) continue;
      const tty = ttyPath.replace(/^\/dev\//, "");
      titles.set(tty, clean);
    }
  } catch {}
  tabTitlesCache = { titles, at: now };
  return titles;
}

async function getTitleCached(sessionId: string, jsonlPath: string): Promise<string | null> {
  const cached = titleCache.get(sessionId);
  const now = Date.now();
  if (cached) {
    const ttl = cached.title ? TITLE_VALUE_RECHECK_MS : TITLE_NULL_RECHECK_MS;
    if (now - cached.probedAt < ttl) return cached.title;
  }
  try {
    const title = await getTitle(jsonlPath);
    titleCache.set(sessionId, { title, probedAt: now });
    return title;
  } catch {
    return cached?.title ?? null;
  }
}

interface StatusInfo {
  status: Status;
  lastActivity: string;
  sessionId: string;
  recordCwd: string | null;
  // Опционально: для активных статусов — когда стартанули и сколько токенов
  busySince?: string;
  inputTokens?: number;
  // Лимит Anthropic API хитнут — claude в терминале спит до ручного вмешательства
  limitHit?: boolean;
  limitResetAt?: string;
  // Открытый AskUserQuestion — модель ждёт ответ-выбор от пользователя; UI показывает кнопки
  openQuestionId?: string;
  // Модель которой отвечал последний assistant-message (напр. claude-opus-5, claude-fable-5)
  model?: string;
  modelAt?: number;  // timestamp записи с моделью (для сравнения со свежестью /model-оверрайда)
}

async function readStatus(jsonlPath: string): Promise<StatusInfo | null> {
  const text = await readTail(jsonlPath);
  const lines = text.split("\n").filter(l => l.trim().startsWith("{"));
  if (lines.length === 0) return null;

  const records: any[] = [];
  for (let i = lines.length - 1; i >= 0 && records.length < 30; i--) {
    try { records.unshift(JSON.parse(lines[i])); } catch {}
  }
  if (records.length === 0) return null;

  const tsRecord = [...records].reverse().find(r => r.timestamp);
  const ts: string = tsRecord?.timestamp ?? new Date().toISOString();
  const sessionId: string = records.find(r => r.sessionId)?.sessionId ?? "";
  const recordCwd: string | null = [...records].reverse().find(r => typeof r.cwd === "string" && r.cwd.length)?.cwd ?? null;
  const ageSec = (Date.now() - new Date(ts).getTime()) / 1000;

  let lastMessage: any = null;
  for (let i = records.length - 1; i >= 0; i--) {
    if (records[i].type === "assistant" || records[i].type === "user") {
      lastMessage = records[i];
      break;
    }
  }

  let status: Status = "unknown";
  if (lastMessage?.type === "user") {
    const c = lastMessage.message?.content;
    const items = Array.isArray(c) ? c : [];
    const textBody = typeof c === "string" ? c : items.filter((x: any) => x?.type === "text").map((x: any) => x?.text ?? "").join("");
    const hasText = textBody.trim().length > 0;
    const hasToolResult = items.some((x: any) => x?.type === "tool_result");
    if (textBody.trimStart().startsWith("/")) {
      // Slash-команды (/rename, /clear, …) — обрабатываются локально клодом
      status = "waiting";
    } else if (!hasText && hasToolResult) {
      // tool_result feedback клоду. Если запись свежая — claude в процессе обработки.
      // Раньше порог был 30 сек, но клод реально может анализировать большой stdout 1-2 мин без эмиссии в jsonl
      // (особенно если стримит ответ в конце). Поднимаем до 3 мин — если за это время не появилось ничего нового,
      // тогда уже считаем что сессия закончила/застряла → "waiting".
      status = ageSec > 180 ? "waiting" : "thinking";
    } else {
      status = ageSec > 600 ? "idle" : "thinking";
    }
  } else if (lastMessage?.type === "assistant") {
    const content = lastMessage.message?.content;
    const items = Array.isArray(content) ? content : [];
    const lastItem = items[items.length - 1];
    if (lastItem?.type === "tool_use") {
      status = ageSec > 600 ? "idle" : "tool";
    } else {
      status = ageSec > 1800 ? "idle" : "waiting";
    }
  }

  // Доп. метрики для активных статусов: время с момента последнего user-сообщения + токены последнего assistant
  let busySince: string | undefined;
  let inputTokens: number | undefined;
  if (status === "thinking" || status === "tool" || status === "waiting") {
    for (let i = records.length - 1; i >= 0; i--) {
      if (records[i].type === "user" && records[i].timestamp) {
        busySince = records[i].timestamp;
        break;
      }
    }
    // Последний assistant-record содержит message.usage.input_tokens / cache_*
    for (let i = records.length - 1; i >= 0; i--) {
      const u = records[i]?.message?.usage;
      if (u && typeof u.input_tokens === "number") {
        inputTokens = (u.input_tokens || 0)
          + (u.cache_read_input_tokens || 0)
          + (u.cache_creation_input_tokens || 0);
        break;
      }
    }
  }

  // Модель — из последнего assistant-message который РЕАЛЬНО отвечает от Anthropic
  // (message.model). Синтетические сообщения дашборда/claude-code имеют model="<synthetic>".
  // modelAt — timestamp этого record'а, нужен чтобы сравнить со свежестью /model-оверрайда.
  // ВАЖНО: идём по всем `lines`, а не по `records` — те обрезаны 30 последними записями,
  // и в активной сессии (поток tool_use/tool_result) последний assistant с model уходит
  // за это окно → label показывал «модель?».
  let model: string | undefined;
  let modelAt = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    // Дешёвый префильтр — не парсим JSON у строк где модели заведомо нет
    if (!lines[i].includes('"model":"claude-')) continue;
    try {
      const rec = JSON.parse(lines[i]);
      const m = rec?.message?.model;
      if (typeof m === "string" && m.startsWith("claude-")) {
        model = m;
        modelAt = rec?.timestamp ? new Date(rec.timestamp).getTime() : 0;
        break;
      }
    } catch {}
  }
  // Окно чтения фиксированное (64 КБ), поэтому в активной сессии последний assistant
  // с полем model то попадает в него, то вылетает за край при большом tool-выхлопе.
  // Без кэша это давало мерцание label'а в UI: то реальная модель, то /model-оверрайд
  // (он выигрывает, когда modelAt=0). Помним последнее найденное значение по sid.
  if (model) {
    lastKnownModel.set(sessionId, { model, at: modelAt });
  } else {
    const cached = lastKnownModel.get(sessionId);
    if (cached) { model = cached.model; modelAt = cached.at; }
  }

  // Детект «лимита Anthropic» в последнем assistant-сообщении
  let limitHit = false;
  let limitResetAt: string | undefined;
  if (lastMessage?.type === "assistant") {
    const c = lastMessage.message?.content;
    const text = typeof c === "string" ? c : (Array.isArray(c) ? c.map((x: any) => x?.text ?? "").join(" ") : "");
    // Авто-сообщения claude code обычно стоят в начале и сами по себе короткие.
    // Чтобы не цеплять случайные упоминания в нормальном тексте — проверяем что текст ИМЕННО НАЧИНАЕТСЯ с лимит-фразы.
    const head = text.trimStart().slice(0, 200);
    // Паттерн 1: персональный лимит — «You've hit your … limit · resets 3:50pm (TZ)»
    const personalLimit = head.match(/^You(?:'ve)?\s+hit\s+your[\s\w-]{0,40}limit[^a-z]*resets\s+(\d{1,2}):(\d{2})(am|pm)?/i);
    if (personalLimit) {
      limitHit = true;
      limitResetAt = `${personalLimit[1]}:${personalLimit[2]}${personalLimit[3] ? personalLimit[3].toLowerCase() : ""}`;
    }
    // Паттерн 2: серверный лимит — «API Error: Server is temporarily limiting requests …»
    else if (/^API\s*Error:\s*Server\s+is\s+temporarily\s+limiting\s+requests/i.test(head)) {
      limitHit = true;
    }
  }

  // Детект открытого AskUserQuestion — последний tool_use с name=AskUserQuestion, не имеющий matching tool_result
  let openQuestionId: string | undefined;
  const askedIds = new Set<string>();
  const answeredIds = new Set<string>();
  for (const r of records) {
    if (r.type === "assistant" && Array.isArray(r.message?.content)) {
      for (const item of r.message.content) {
        if (item?.type === "tool_use" && item?.name === "AskUserQuestion" && typeof item.id === "string") {
          askedIds.add(item.id);
        }
      }
    } else if (r.type === "user" && Array.isArray(r.message?.content)) {
      for (const item of r.message.content) {
        if (item?.type === "tool_result" && typeof item.tool_use_id === "string") {
          answeredIds.add(item.tool_use_id);
        }
      }
    }
  }
  for (const id of askedIds) {
    if (!answeredIds.has(id)) openQuestionId = id;  // last unanswered wins
  }

  return { status, lastActivity: ts, sessionId, recordCwd, busySince, inputTokens, limitHit, limitResetAt, openQuestionId, model, modelAt };
}

interface PidInfo {
  pid: number;
  cwd: string;
  tty: string | null;
  isDesktop: boolean;
  used: boolean;
  sessionId: string;
  resumeSid: string;  // sid из `claude --resume <sid>` — обходит баг 2.1.121 где metadata-sessionId ≠ jsonl-sid
  name: string;
  claudeStatus?: string;  // "idle" | "busy" — реальный статус от самого claude (из ~/.claude/sessions/<pid>.json)
  claudeStatusAt?: number;  // unix-ms updatedAt этого статуса
  lastBusyAt?: number;  // для hysteresis: пока < 2с от последнего busy — показываем "думает"
}

// Расширенное окно поиска jsonl'ов — сессии с customTitle (юзер их /rename'ил через дашборд)
// должны показываться на welcome-grid независимо от активности. Иначе после 3-дневного простоя
// компа + 7d FRESH_MS сессии массово выпадают. Фильтр по customTitle делается уже в snapshot
// (там getTitleCached кэширован). Здесь просто расширяем окно до 60 дней.
const EXTENDED_FRESH_MS = 60 * 24 * 60 * 60 * 1000;
async function findAllFreshJsonls(): Promise<{ path: string; mtime: number }[]> {
  let subdirs: string[];
  try { subdirs = await readdir(PROJECTS_DIR); } catch { return []; }
  const now = Date.now();
  const out: { path: string; mtime: number }[] = [];
  await Promise.all(subdirs.map(async d => {
    const dirPath = join(PROJECTS_DIR, d);
    let files: string[];
    try { files = await readdir(dirPath); } catch { return; }
    for (const f of files) {
      if (!f.endsWith(".jsonl")) continue;
      const p = join(dirPath, f);
      try {
        const s = await stat(p);
        if (now - s.mtimeMs <= EXTENDED_FRESH_MS) out.push({ path: p, mtime: s.mtimeMs });
      } catch {}
    }
  }));
  return out;
}

interface CachedPidInfo {
  cwd: string;
  tty: string | null;
  isDesktop: boolean;
  sessionId: string;
  resumeSid: string;
  name: string;
  claudeStatus?: string;
  claudeStatusAt?: number;
  lastBusyAt?: number;  // unix-ms когда последний раз видели busy — для hysteresis
  lastProbedAt: number;
}
const pidInfoCache = new Map<number, CachedPidInfo>();
const PID_CACHE_TTL_MS = 10_000;

async function readPidMetadata(pid: number): Promise<{ sessionId: string; name: string; cwd: string; status: string; updatedAt: number } | null> {
  try {
    const fp = join(homedir(), ".claude", "sessions", `${pid}.json`);
    const data = await Bun.file(fp).json();
    return {
      sessionId: typeof data?.sessionId === "string" ? data.sessionId : "",
      name: typeof data?.name === "string" ? data.name : "",
      cwd: typeof data?.cwd === "string" ? data.cwd : "",
      // Claude САМ пишет сюда свой реальный статус: "idle" или "busy". Это надёжнее
      // эвристик по jsonl и AppleScript spinner-парсинга. Используем как источник правды.
      status: typeof data?.status === "string" ? data.status : "",
      updatedAt: typeof data?.updatedAt === "number" ? data.updatedAt : 0,
    };
  } catch { return null; }
}

async function gatherPidInfos(): Promise<PidInfo[]> {
  const pids = await findClaudePids();
  const aliveSet = new Set(pids);
  for (const cachedPid of pidInfoCache.keys()) {
    if (!aliveSet.has(cachedPid)) pidInfoCache.delete(cachedPid);
  }
  const now = Date.now();
  const infos: PidInfo[] = [];
  await Promise.all(pids.map(async pid => {
    const cached = pidInfoCache.get(pid);
    // claudeStatus читаем ВСЕГДА (даже из cache) — это real-time live-статус от claude.
    // Остальные поля (cwd, tty, sessionId) можно из cache, они меняются редко.
    const liveMeta = await readPidMetadata(pid);
    const claudeStatus = liveMeta?.status;
    const claudeStatusAt = liveMeta?.updatedAt;
    // Hysteresis: запоминаем когда последний раз видели busy. Это позволит status логике
    // показывать "думает" ещё ~2с после первого idle — чтоб не было дребезга на короткой паузе.
    let lastBusyAt = cached?.lastBusyAt;
    // Обновляем lastBusyAt ТОЛЬКО если metadata свежая (< 60с). Иначе устаревший claudeStatus="busy"
    // (если процесс claude умер не обновив свой metadata) будет вечно тянуть now → lastBusyAt будет
    // вечно свежим → snapshot вечно вернёт "thinking", даже когда сессия давно простаивает.
    const STALE_META_MS = 60_000;
    if (claudeStatus === "busy" && claudeStatusAt && (now - claudeStatusAt < STALE_META_MS)) {
      lastBusyAt = now;
    }
    if (cached && now - cached.lastProbedAt < PID_CACHE_TTL_MS) {
      infos.push({ pid, cwd: cached.cwd, tty: cached.tty, isDesktop: cached.isDesktop, used: false, sessionId: cached.sessionId, resumeSid: cached.resumeSid, name: cached.name, claudeStatus, claudeStatusAt, lastBusyAt });
      cached.claudeStatus = claudeStatus;
      cached.claudeStatusAt = claudeStatusAt;
      cached.lastBusyAt = lastBusyAt;
      return;
    }
    const info = await pidInfo(pid);
    const cwd = info.cwd || liveMeta?.cwd || "";
    if (!cwd) {
      if (cached) {
        infos.push({ pid, cwd: cached.cwd, tty: cached.tty, isDesktop: cached.isDesktop, used: false, sessionId: cached.sessionId, resumeSid: cached.resumeSid, name: cached.name, claudeStatus, claudeStatusAt, lastBusyAt });
      }
      return;
    }
    const isDesktop = /disclaimer/i.test(info.ppidComm) || info.tty === null;
    const sessionId = liveMeta?.sessionId ?? "";
    const resumeSid = info.resumeSid;
    const name = liveMeta?.name ?? "";
    pidInfoCache.set(pid, { cwd, tty: info.tty, isDesktop, sessionId, resumeSid, name, claudeStatus, claudeStatusAt, lastBusyAt, lastProbedAt: now });
    infos.push({ pid, cwd, tty: info.tty, isDesktop, used: false, sessionId, resumeSid, name, claudeStatus, claudeStatusAt, lastBusyAt });
  }));
  return infos;
}

function bindPid(jsonlSessionId: string, jsonlCwd: string | null, pidInfos: PidInfo[]): PidInfo | null {
  // 1. exact sessionId match. ПРИОРИТЕТ: с tty (terminal-resume) > без tty (Claude.app headless).
  // Иначе Claude.app перехватывает binding и наш Terminal-resume становится stub'ом.
  if (jsonlSessionId) {
    const matches = pidInfos.filter(p => !p.used && p.sessionId === jsonlSessionId);
    if (matches.length > 0) {
      const withTty = matches.find(p => p.tty);
      return withTty ?? matches[0];
    }
  }
  // 1b. resume-sid match. claude --resume <sid> в 2.1.121 пишет в metadata НОВЫЙ sessionId,
  // но jsonl продолжается под старым sid из --resume. Без этого fallback'а резюмированная сессия
  // показывается без tty и в неё нельзя слать через дашборд.
  if (jsonlSessionId) {
    const matches = pidInfos.filter(p => !p.used && p.resumeSid === jsonlSessionId);
    if (matches.length > 0) {
      const withTty = matches.find(p => p.tty);
      return withTty ?? matches[0];
    }
  }
  // 2. cwd fallback — но НЕ привязывать к pid'у, у которого известен другой sessionId.
  if (jsonlCwd) {
    const matches = pidInfos.filter(p => !p.used && p.cwd === jsonlCwd && (!p.sessionId || p.sessionId === jsonlSessionId || p.resumeSid === jsonlSessionId));
    if (matches.length > 0) {
      const withTty = matches.find(p => p.tty);
      return withTty ?? matches[0];
    }
  }
  return null;
}

function normalizeTitle(s: string): string {
  return s.replace(/…$/, "").trim().toLowerCase();
}

function bindPidByTitle(
  title: string | null,
  pidInfos: PidInfo[],
  tabTitles: Map<string, string>,
  jsonlSessionId?: string,
): PidInfo | null {
  if (!title) return null;
  const target = normalizeTitle(title);
  if (!target) return null;
  for (const [tty, tabTitle] of tabTitles) {
    const tt = normalizeTitle(tabTitle);
    if (tt === target || tt.startsWith(target) || target.startsWith(tt)) {
      // То же условие: не привязывать к pid'у с известным другим sessionId
      // (учитываем resumeSid — см. bindPid 1b).
      const pid = pidInfos.find(p => !p.used && p.tty === tty && (!p.sessionId || !jsonlSessionId || p.sessionId === jsonlSessionId || p.resumeSid === jsonlSessionId));
      if (pid) return pid;
    }
  }
  return null;
}

const sessionStickyCache = new Map<string, { session: Session; lastSeenAt: number }>();
const SESSION_STICKY_MS = 30_000;

// Главная сессия (управляющая дашбордом) — закреплена сверху, не удаляется.
const MAIN_SESSION_FILE = join(homedir(), ".cc-dashboard", "main-session.json");
let mainSessionSid: string | null = null;
try {
  const data = await Bun.file(MAIN_SESSION_FILE).json();
  if (data?.sid) mainSessionSid = String(data.sid);
} catch {}

// «Отстойник» — закрытые сессии, скрытые пользователем. Map<sid, {cwd, title}>.
const HIDDEN_SIDS_FILE = join(homedir(), ".cc-dashboard", "hidden-sids.json");
type HiddenInfo = { cwd?: string; title?: string };
let hiddenSids = new Map<string, HiddenInfo>();
try {
  const data = await Bun.file(HIDDEN_SIDS_FILE).json();
  if (Array.isArray(data)) {
    // legacy format — array of strings
    for (const sid of data) hiddenSids.set(sid, {});
  } else if (data && typeof data === "object") {
    for (const [sid, info] of Object.entries(data)) {
      hiddenSids.set(sid, (info && typeof info === "object") ? info as HiddenInfo : {});
    }
  }
} catch {}
async function saveHiddenSids() {
  const obj: Record<string, HiddenInfo> = {};
  for (const [k, v] of hiddenSids) obj[k] = v;
  await Bun.write(HIDDEN_SIDS_FILE, JSON.stringify(obj, null, 2));
}

// Scan installed Claude Code plugins for custom slash commands.
// Plugin commands are .md files with YAML frontmatter (description: ...).
let cachedPluginCommands: Array<{ name: string; desc: string }> | null = null;
let pluginCommandsCachedAt = 0;
const PLUGIN_COMMANDS_TTL_MS = 60_000;

async function discoverPluginCommands(): Promise<Array<{ name: string; desc: string }>> {
  if (cachedPluginCommands && Date.now() - pluginCommandsCachedAt < PLUGIN_COMMANDS_TTL_MS) {
    return cachedPluginCommands;
  }
  const result: Array<{ name: string; desc: string }> = [];
  const dirs: Array<{ path: string; tag: string }> = [
    { path: join(homedir(), ".claude", "commands"), tag: "user" },
  ];
  // Installed plugins
  try {
    const installed = await Bun.file(join(homedir(), ".claude", "plugins", "installed_plugins.json")).json();
    for (const [key, installs] of Object.entries(installed.plugins ?? {})) {
      for (const inst of installs as any[]) {
        if (inst?.installPath) {
          dirs.push({ path: join(inst.installPath, "commands"), tag: String(key).split("@")[0] });
        }
      }
    }
  } catch {}
  for (const { path: dir, tag } of dirs) {
    try {
      const files = await readdir(dir);
      for (const f of files) {
        if (!f.endsWith(".md")) continue;
        const name = "/" + f.replace(/\.md$/, "");
        let desc = `плагин ${tag}`;
        try {
          const content = await Bun.file(join(dir, f)).text();
          const fm = content.match(/^---\s*\n([\s\S]*?)\n---/);
          if (fm) {
            const dm = fm[1].match(/^description:\s*(.+)$/m);
            if (dm) desc = dm[1].trim().replace(/^["']|["']$/g, "");
          }
        } catch {}
        if (!result.some(r => r.name === name)) result.push({ name, desc });
      }
    } catch {}
  }
  cachedPluginCommands = result;
  pluginCommandsCachedAt = Date.now();
  return result;
}

// === kid-dash интеграция ===
// Опрашиваем kid-dash сервер на 127.0.0.1:8788/api/state. Кэшируем 5 сек.
// Если kid-dash недоступен (нет процесса) — child_active молча считаем false.
const KID_DASH_STATE_TTL_MS = 5000;
let kidDashStateCache: { at: number; value: any | null } = { at: 0, value: null };
async function fetchKidDashState(): Promise<{ child_active: boolean; current_subject: string | null; expected_end: string | null; last_message_ts: string | null } | null> {
  if (Date.now() - kidDashStateCache.at < KID_DASH_STATE_TTL_MS) return kidDashStateCache.value;
  try {
    const r = await fetch("http://127.0.0.1:8788/api/state", { signal: AbortSignal.timeout(1500) });
    if (!r.ok) { kidDashStateCache = { at: Date.now(), value: null }; return null; }
    const v = await r.json();
    kidDashStateCache = { at: Date.now(), value: v };
    return v;
  } catch {
    kidDashStateCache = { at: Date.now(), value: null };
    return null;
  }
}
const KID_DASH_CWD = join(homedir(), "Documents", "клод", "kid-dash");
const KID_DASH_RUNTIME = join(homedir(), ".kid-dash");
// Override-таймаут: мама подтвердила «точно прервать урок» → разблокировка на 60 сек
const KID_DASH_OVERRIDE_DURATION_MS = 60 * 1000;
let kidDashOverrideUntil: number | null = null;
function isKidChatSession(s: { cwd: string }): boolean {
  // Только по CWD ~/.kid-dash/ — title-match убран чтобы не путать с маминой dev-сессией
  // «Kid Dash (mom)» которая живёт в ~/Documents/клод/kid-dash/
  return !!(s.cwd && (s.cwd === KID_DASH_RUNTIME || s.cwd.startsWith(KID_DASH_RUNTIME + "/")));
}

async function snapshot(): Promise<Session[]> {
  const [freshJsonls, pidInfos, extProcs, tabTitles, selfId] = await Promise.all([
    findAllFreshJsonls(),
    gatherPidInfos(),
    findLiveExternalProcs(),
    getTabTitles(),
    getSelfSessionId(),
  ]);
  // Также включаем jsonl каждого ЖИВОГО claude-процесса даже если файл не «свежий» (за пределами 24ч).
  // Иначе долго бездействующая, но запущенная сессия показывается как pid-XXXXX без истории.
  // Пробуем ОБА — sessionId (текущий внутренний claude id) и resumeSid (sid из `claude --resume <sid>`,
  // именно под ним пишется jsonl в 2.1.121). Без resumeSid резюмированные сессии проваливались:
  // sessionId в metadata был `9df0744b`, а реальный jsonl под `6f8d2122` — файла не находилось.
  const knownPaths = new Set(freshJsonls.map(j => j.path));
  for (const p of pidInfos) {
    const sids = [p.resumeSid, p.sessionId].filter(Boolean);
    if (sids.length === 0) continue;
    try {
      const dirs = await readdir(PROJECTS_DIR);
      outer: for (const d of dirs) {
        for (const sid of sids) {
          const candidate = join(PROJECTS_DIR, d, sid + ".jsonl");
          if (knownPaths.has(candidate)) continue;
          try {
            const s = await stat(candidate);
            freshJsonls.push({ path: candidate, mtime: s.mtimeMs });
            knownPaths.add(candidate);
            break outer;
          } catch {}
        }
      }
    } catch {}
  }
  freshJsonls.sort((a, b) => b.mtime - a.mtime);

  const sessions: Session[] = [];
  const now = Date.now();

  // 1. Show sessions with a recent jsonl (the activity-driven view)
  for (const j of freshJsonls) {
    try {
      const fileName = j.path.split("/").pop() ?? "";
      const sessionId = fileName.replace(/\.jsonl$/, "");
      // Возрастной фильтр: если jsonl старше FRESH_MS (7 дней), показываем только если у сессии
      // есть customTitle (юзер её /rename'ил через дашборд — считается «своей», должна жить вечно).
      // Без customTitle старые jsonl уходят в архив «Сессии из Claude.app». Это защищает welcome-grid
      // от накопления сотен старых Claude.app-сессий и от пропаданий после многодневного простоя мака.
      if (now - j.mtime > FRESH_MS) {
        const hasLivePid = pidInfos.some(p => !p.used && p.sessionId === sessionId);
        const hasCustomTitleForOld = !!(await getTitleCached(sessionId, j.path));
        if (!hasLivePid && !hasCustomTitleForOld) continue;
      }
      // Headless: Claude.app или sidechain. Пропускаем если:
      // 1) нет живого `claude --resume` процесса с тем же sessionId, И
      // 2) у сессии нет customTitle (не /rename'ена юзером через дашборд).
      // Живой pid спасает всегда (Claude.app-чат становится картой с бейджем desktop).
      // Раньше здесь скипались ВСЕ мёртвые headless-сессии → они автоматически уходили
      // в раздел «Сессии из Claude.app» (drawer). Юзер жаловался: он их не усыплял,
      // а они «пропадают в закрытые». Теперь /rename-нутые сессии остаются на welcome-grid
      // как обычные мёртвые (спят) с кнопкой «Разбудить».
      if (await isHeadlessOrSidechain(j.path)) {
        const hasLivePid = pidInfos.some(p => !p.used && p.sessionId === sessionId);
        const hasCustomTitle = !!(await getTitleCached(sessionId, j.path));
        if (!hasLivePid && !hasCustomTitle) continue;
      }
      const st = await readStatus(j.path);
      if (!st) continue;
      // sessionId уже извлечён выше из имени файла
      const jsonlCwd = st.recordCwd;
      const customTitle = await getTitleCached(sessionId, j.path);

      // Bind: by sessionId (from claude metadata) first, then cwd, then tab-title.
      let bound = bindPid(sessionId, jsonlCwd, pidInfos);
      if (!bound) bound = bindPidByTitle(customTitle, pidInfos, tabTitles, sessionId);
      // Если сессия переключена на другого CLI-агента (kimi / agy / codex) — ищем его живой процесс на tty.
      let extState = getSessionAgentState(sessionId);
      const rawExtHit = extState && extState.agent !== "claude"
        ? extProcs.find(p => p.agent === extState.agent && ((extState.pid && p.pid === extState.pid) || (extState.tty && p.tty === extState.tty)))
        : undefined;
      if (bound?.tty && (bound.sessionId === sessionId || bound.resumeSid === sessionId) &&
          !rawExtHit && extState && extState.agent !== "claude" && !restoringSessions.has(sessionId) &&
          now - extState.switchedAtMs > 5000) {
        resetSessionAgentToClaude(sessionId, bound.tty ?? null, jsonlCwd ?? bound.cwd ?? extState.cwd);
        extState = getSessionAgentState(sessionId);
      }
      if (extState && extState.agent !== "claude") bound = null;
      if (bound) bound.used = true;
      const extHit = !bound ? rawExtHit : undefined;
      const activeAgent: AgentKind = bound ? "claude" : (extHit ? extHit.agent : (extState?.agent ?? "claude"));
      const effectiveTty = bound?.tty ?? extHit?.tty ?? null;
      const effectivePid = bound?.pid ?? extHit?.pid ?? -1;

      // Headless background process (например `claude --print` из run.py / launchd job):
      // нет TTY, нет /title — это рабочая лошадка, не интерактивный чат.
      // jsonl без queue-operation, isHeadlessOrSidechain не сработал, но визуально это шум.
      if (bound && !bound.tty && !customTitle && !bound.name) continue;

      // Filter out orphan jsonls (no live pid bound) older than ORPHAN_MAX_AGE_MS —
      // these are historical session files whose process has already exited.
      // ИСКЛЮЧЕНИЕ: если у sid есть customTitle (юзер /rename'ил через дашборд),
      // не выбрасываем даже если старая — она «своя», должна оставаться на welcome-grid.
      if (!bound && !extHit && now - j.mtime > ORPHAN_MAX_AGE_MS && !customTitle) continue;

      const cwd = (activeAgent !== "claude" ? extState?.cwd : undefined) ?? jsonlCwd ?? bound?.cwd ?? "unknown";
      const tabTitle = effectiveTty ? tabTitles.get(effectiveTty) ?? null : null;
      // Title precedence: customTitle (jsonl, /rename) > metadata name (/title) > tab title > nothing
      const title = customTitle ?? extState?.dashboardTitle ?? (bound?.name || null) ?? tabTitle;
      sessions.push({
        pid: effectivePid,
        sessionId,
        title,
        cwd,
        cwdLabel: cwd.replace(homedir(), "~"),
        tty: effectiveTty,
        isDesktop: bound ? bound.isDesktop : !effectiveTty,
        agent: activeAgent,
        isSelf: selfId !== "" && sessionId === selfId,
        // Status: реальный live-статус от самого claude (если есть) → надёжнее эвристик.
        // claude пишет "busy" когда обрабатывает / отвечает, "idle" когда ждёт пользователя.
        // Hysteresis: после busy ещё HYST_MS показываем "думает" — claude между шагами
        // на доли секунды переключается в idle (создаёт дребезг).
        status: (() => {
          const HYST_MS = 2500;
          const STALE_META_MS = 60_000;  // metadata старше 60с — игнорируем (claude молча умер)
          const now = Date.now();
          const csAt = bound?.claudeStatusAt ?? 0;
          const metaStale = csAt && (now - csAt > STALE_META_MS);
          const cs = metaStale ? undefined : bound?.claudeStatus;
          const lastBusy = bound?.lastBusyAt ?? 0;
          if (cs === "busy" || (lastBusy && now - lastBusy < HYST_MS)) return "thinking";
          if (cs === "idle") {
            const ageMin = (now - csAt) / 60000;
            return ageMin < 10 ? "waiting" : "idle";
          }
          return st.status;  // fallback на jsonl-эвристику если metadata нет или устарела
        })(),
        lastActivity: st.lastActivity,
        lastActivityRel: relTime(st.lastActivity),
        busySince: st.busySince,
        inputTokens: st.inputTokens,
        limitHit: st.limitHit,
        limitResetAt: st.limitResetAt,
        isMain: mainSessionSid !== null && sessionId === mainSessionSid,
        hasOpenQuestion: !!st.openQuestionId,
        // Модель: если есть /model-оверрайд И он новее последнего assistant-ответа с моделью —
        // показываем оверрайд (юзер переключил, ответа ещё не было). Иначе — реальная модель
        // из jsonl. Запись оверрайда НЕ удаляем даже когда она «устарела»: это выбор юзера,
        // он нужен при restore/wake чтобы поднять сессию с нужной моделью (--model).
        model: (() => {
          const ov = sessionModelOverride.get(sessionId);
          if (activeAgent === "kimi" && extState) {
            if (ov && ov.at > extState.switchedAtMs && !ov.model.startsWith("claude-")) return ov.model;
            return getKimiSessionModel(extState);
          }
          if (activeAgent === "codex" && extState) {
            return getCodexSessionInfo(extState).model;
          }
          if (activeAgent !== "claude" && extState) {
            if (ov && ov.at > extState.switchedAtMs && !ov.model.startsWith("claude-")) return ov.model;
            return undefined;
          }
          if (ov && ov.at > (st.modelAt ?? 0) && ov.model.startsWith("claude-")) return ov.model;
          return st.model;
        })(),
        effort: activeAgent === "kimi" && extState
          ? getKimiSessionInfo(extState).effort
          : (activeAgent === "codex" && extState ? getCodexSessionInfo(extState).effort : undefined),
      });

      sessionMeta.set(sessionId, {
        jsonlPath: j.path,
        title,
        tty: effectiveTty,
        cwd,
        pid: effectivePid,
      });
    } catch (e) {
      console.error(`session ${j.path}:`, e);
    }
  }

  // 2. Stub cards for live terminal processes that didn't bind to any jsonl —
  //    these are running terminal windows that haven't written to a jsonl recently.
  //    Skip desktop/headless processes without tty — they're rarely useful as standalone cards.
  //    Skip processes whose sessionId УЖЕ привязан к карточке (split-brain: Claude.app + Terminal
  //    запущены параллельно для одного sessionId — показывать только основную, без дубля).
  const boundSessionIds = new Set(sessions.map(s => s.sessionId));
  for (const [sid, state] of getStandaloneSessions()) {
    if (boundSessionIds.has(sid)) continue;
    const external = state.agent !== "claude"
      ? extProcs.find(p => p.agent === state.agent && (p.pid === state.pid || p.tty === state.tty))
      : undefined;
    const claude = state.agent === "claude"
      ? pidInfos.find(p => p.tty && (p.sessionId === sid || p.resumeSid === sid || p.pid === state.pid))
      : undefined;
    if (claude) claude.used = true;
    const pid = external?.pid ?? claude?.pid ?? -1;
    const tty = external?.tty ?? claude?.tty ?? null;
    const { model, effort } = state.agent === "codex" ? getCodexSessionInfo(state)
      : state.agent === "kimi" ? getKimiSessionInfo(state) : {};
    const title = state.dashboardTitle ?? null;
    sessions.push({
      sessionId: sid, title, pid, tty, cwd: state.cwd, cwdLabel: state.cwd.replace(homedir(), "~"),
      isDesktop: false, isSelf: false, agent: state.agent, status: pid > 0 ? "waiting" : "idle",
      lastActivity: state.switchedAt, lastActivityRel: relTime(state.switchedAt), model, effort,
    });
    sessionMeta.set(sid, { jsonlPath: "", title, pid, tty, cwd: state.cwd });
  }
  for (const p of pidInfos) {
    if (p.used) continue;
    if (!p.tty) continue;
    if (p.sessionId && boundSessionIds.has(p.sessionId)) continue;
    const stubId = `pid-${p.pid}`;
    const tabTitle = tabTitles.get(p.tty) ?? null;
    sessions.push({
      pid: p.pid,
      sessionId: stubId,
      title: p.name || tabTitle,
      cwd: p.cwd,
      cwdLabel: p.cwd.replace(homedir(), "~"),
      tty: p.tty,
      isDesktop: p.isDesktop,
      isSelf: false,
      status: "idle",
      lastActivity: new Date(0).toISOString(),
      lastActivityRel: "—",
    });
    sessionMeta.set(stubId, { jsonlPath: "", tty: p.tty, cwd: p.cwd, pid: p.pid });
  }

  // 3. Sticky merge: if a session was in the previous snapshot but is missing now,
  //    keep it for SESSION_STICKY_MS. Eliminates flicker from transient probe failures.
  const freshIds = new Set(sessions.map(s => s.sessionId));
  for (const s of sessions) sessionStickyCache.set(s.sessionId, { session: s, lastSeenAt: now });
  for (const [sid, entry] of sessionStickyCache) {
    if (freshIds.has(sid)) continue;
    if (now - entry.lastSeenAt > SESSION_STICKY_MS) {
      sessionStickyCache.delete(sid);
      continue;
    }
    sessions.push(entry.session);
  }

  // TUI live AskUserQuestion: для каждой сессии с tty читаем visible-contents Terminal-вкладки
  // и парсим открытый модал. Это вылавливает вопросы, которые claude ещё не флашнул в jsonl.
  // А также: используем TUI как источник правды для status — если в TUI нет spinner'а
  // (вида «· Enchanting… (NNs · ↓ X tokens · …)»), значит claude закончил, status → waiting.
  // Это покрывает gap'ы jsonl-эвристики (например свежий tool_result, но claude уже завершил).
  try {
    for (const s of sessions) {
      if (!s.agent || s.agent === "claude") continue;
      const state = getSessionAgentState(s.sessionId);
      const activity = state && s.tty ? readExternalActivity(state) : undefined;
      s.status = activity?.status ?? (s.tty ? "unknown" : "idle");
      s.busySince = activity?.busySince;
      s.activityDetail = activity?.detail;
      if (activity?.lastActivity) {
        s.lastActivity = activity.lastActivity;
        s.lastActivityRel = relTime(activity.lastActivity);
      }
      s.inputTokens = undefined;
      s.limitHit = undefined;
      s.limitResetAt = undefined;
      s.hasOpenQuestion = false;
    }
    // Selective scrape: AppleScript только для активных tty (status thinking/tool/waiting).
    // idle/unknown сессии — пропускаем, у них нет модалов и нет spinner'а.
    // Это снижает нагрузку с ~15 tabs scrape до 2-3 на типичный snapshot.
    const ttysToScrape = new Set<string>();
    for (const s of sessions) {
      if (!s.tty) continue;
      if (s.status === "thinking" || s.status === "tool" || s.status === "waiting" || (s.agent && s.agent !== "claude")) {
        ttysToScrape.add(s.tty);
      }
    }
    const all = ttysToScrape.size > 0 ? await readAllTerminalContents(ttysToScrape) : new Map<string, string>();
    for (const s of sessions) {
      if (!s.tty) continue;
      const text = all.get(s.tty);
      const agentState = getSessionAgentState(s.sessionId);
      const observed = observedAgentAutomation(agentState ?? { agent: "claude" }, text);
      if (observed !== undefined || agentState?.launchedAtMs) {
        s.automation = observed === undefined ? "pending" : observed ? "active" : "manual";
      }
      if (!text) continue;
      if (!s.hasOpenQuestion) {
        const q = parseTuiModal(text);
        if (q) {
          s.hasOpenQuestion = true;
          s.openQuestion = q;
          if (s.agent && s.agent !== "claude") s.status = "attention";
          else if (s.status === "idle" || s.status === "unknown") s.status = "waiting";
        }
      }
      // Spinner-override УБРАН: claude metadata теперь source of truth для статуса,
      // и TUI spinner detection ломает hysteresis (видит чистый prompt между шагами claude
      // и сбрасывает status на waiting). Сохраняем здесь только модал-парсинг.
    }
  } catch (e) {
    console.error("[tui-scrape]", e);
  }

  // kid-dash интеграция: помечаем Ребёнок-чат-сессию + блокировка по child_active
  try {
    const kdState = await fetchKidDashState();
    const overrideUntil = kidDashOverrideUntil;  // см. ниже — мама может временно разблокировать на минуту
    const overrideActive = overrideUntil && Date.now() < overrideUntil;
    for (const s of sessions) {
      if (isKidChatSession(s)) {
        const blocked = !overrideActive && !!(kdState?.child_active);
        s.kidDash = {
          isChildChat: true,
          isBlocked: blocked,
          currentSubject: kdState?.current_subject ?? null,
          expectedEnd: kdState?.expected_end ?? null,
        };
      }
    }
  } catch (e) {
    console.error("[kid-dash sync]", e);
  }

  // Отфильтровать скрытые пользователем сессии (плюс по пути обновим cwd/title в hiddenSids)
  const filtered = hiddenSids.size > 0
    ? sessions.filter(s => {
        if (hiddenSids.has(s.sessionId)) {
          hiddenSids.set(s.sessionId, { cwd: s.cwd, title: s.title || undefined });
          return false;
        }
        return true;
      })
    : sessions;

  // Death log — сравниваем текущий snapshot с последним запомненным. Если sid раньше
  // был жив (pid>0), а сейчас мёртв (pid<0) или пропал — пишем DIED в лог.
  // Симметрично REVIVED когда мёртвая сессия ожила. Файл: ~/.cc-dashboard/session-deaths.log.
  // Цель: диагностика самопадений (VPN, 2ATM, ARoma bet упавшие сами). Логика лёгкая —
  // просто fire-and-forget, не блокирует snapshot.
  try { logDeathDiff(filtered); } catch {}
  return filtered;
}

// Death log — Map sid → {pid, title, cwd} с прошлого snapshot.
// Обновляется на каждый snapshot(). Если pid перешёл >0 → <0 (или sid пропал) — DIED.
// Если наоборот (<0 → >0) — REVIVED.
const lastSnapshotState = new Map<string, { pid: number; title: string | null; cwd: string }>();
const DEATH_LOG_PATH = join(homedir(), ".cc-dashboard", "session-deaths.log");
function logDeathDiff(sessions: Session[]) {
  const currentSids = new Set<string>();
  const deaths: string[] = [];
  const revivals: string[] = [];
  for (const s of sessions) {
    currentSids.add(s.sessionId);
    const prev = lastSnapshotState.get(s.sessionId);
    const nowAlive = s.pid > 0;
    if (prev) {
      const prevAlive = prev.pid > 0;
      if (prevAlive && !nowAlive) {
        deaths.push(`${new Date().toISOString()} | DIED    | ${s.sessionId.slice(0,8)} | "${s.title ?? '?'}" | cwd=${s.cwd}`);
      } else if (!prevAlive && nowAlive) {
        revivals.push(`${new Date().toISOString()} | REVIVED | ${s.sessionId.slice(0,8)} | "${s.title ?? '?'}" | pid=${s.pid}`);
      }
    }
    lastSnapshotState.set(s.sessionId, { pid: s.pid, title: s.title, cwd: s.cwd });
  }
  // Sessions которые пропали из snapshot вообще (например ушли в hidden) — тоже death,
  // если раньше были живы.
  for (const [sid, prev] of lastSnapshotState) {
    if (!currentSids.has(sid)) {
      if (prev.pid > 0) {
        deaths.push(`${new Date().toISOString()} | DIED    | ${sid.slice(0,8)} | "${prev.title ?? '?'}" | cwd=${prev.cwd} (пропала из snapshot — hidden?)`);
      }
      lastSnapshotState.delete(sid);
    }
  }
  if (deaths.length === 0 && revivals.length === 0) return;
  if (deaths.length) requestTabReap(30 * 1000);  // во вкладке умершей сессии осталась пустая оболочка
  const line = [...deaths, ...revivals].join("\n") + "\n";
  // Fire-and-forget append. Bun.write перезаписывает, поэтому нужен именно appendFile.
  appendFile(DEATH_LOG_PATH, line).catch(() => {});
  // Плюс в stdout — чтобы в out.log сразу было видно смерти рядом с send/restore записями.
  for (const l of [...deaths, ...revivals]) console.log("[death-log] " + l);
}

interface QuestionOption { label: string; description?: string; isFreeText?: boolean; tuiNum?: number }
interface OpenQuestion {
  toolUseId: string;
  question: string;
  header?: string;
  multiSelect: boolean;
  options: QuestionOption[];
  answered: boolean;
  answeredWith?: string;
  // Multi-tab modal: claude задал несколько вопросов сразу + одна кнопка Submit (header вида
  // «← ☐ Tab1 ☐ Tab2 ✔ Submit →»). Dashboard показывает по одному вопросу за раз с кнопкой Далее.
  isMultiTab?: boolean;
  // Внутри multi-tab — финальный экран подтверждения («Review your answers / Submit answers / Cancel»).
  // Dashboard рендерит кнопку «Отправить ответы».
  isSubmitReview?: boolean;
  // 1-based позиция опции, на которой сейчас стоит TUI-курсор (› / ❯ / ▸ / → / ▶)
  selectedIdx?: number;
  modalKind?: "claude" | "kimi-question" | "kimi-question-submit" | "kimi-approval" | "codex" | "codex-question";
  kimiAutoSubmit?: boolean;
}
interface Message {
  role: "user" | "assistant" | "progress" | "tool" | "question";
  text: string;
  ts: string;
  question?: OpenQuestion;
}

function compactToolUse(item: any): string {
  const name = item?.name ?? "?";
  const input = item?.input ?? {};
  const keys = Object.keys(input);
  if (name === "Bash" && typeof input.command === "string") {
    return `🔧 Bash \`${input.command.slice(0, 200)}\``;
  }
  if (name === "Read" && typeof input.file_path === "string") {
    return `📖 Read \`${input.file_path}\``;
  }
  if (name === "Edit" && typeof input.file_path === "string") {
    return `✏️ Edit \`${input.file_path}\``;
  }
  if (name === "Write" && typeof input.file_path === "string") {
    return `📝 Write \`${input.file_path}\``;
  }
  if (name === "WebFetch" && typeof input.url === "string") {
    return `🌐 WebFetch \`${input.url}\``;
  }
  if (name === "Grep" && typeof input.pattern === "string") {
    return `🔍 Grep \`${input.pattern}\``;
  }
  if (name === "Glob" && typeof input.pattern === "string") {
    return `🗂 Glob \`${input.pattern}\``;
  }
  if (name === "TodoWrite") {
    return `☑️ TodoWrite`;
  }
  const preview = keys.slice(0, 2).map(k => `${k}=${JSON.stringify(input[k]).slice(0, 60)}`).join(", ");
  return `🔧 ${name}(${preview})`;
}

function compactToolResult(item: any): string {
  const content = item?.content;
  let text = "";
  if (typeof content === "string") text = content;
  else if (Array.isArray(content)) text = content.map((c: any) => typeof c?.text === "string" ? c.text : "").join("");
  text = text.replace(/\s+/g, " ").trim();
  if (text.length > 200) text = text.slice(0, 200) + "…";
  return `✓ ${text}`;
}

async function readMessages(jsonlPath: string, limitBytes = 256 * 1024): Promise<Message[]> {
  // Adaptive: стартуем с limitBytes (или с полного размера файла, если он меньше), при недостатке user/assistant
  // расширяем окно до 16МБ. Без этого маленькие jsonl'ы (< 256КБ) пропускали первое чтение из-за условия.
  const file = Bun.file(jsonlPath);
  const totalSize = file.size;
  let win = Math.min(limitBytes, Math.max(totalSize, 4096));
  let messages: Message[] = [];
  let firstPass = true;
  while (firstPass || (messages.length < 5 && win < 16 * 1024 * 1024)) {
    firstPass = false;
    const text = await readTail(jsonlPath, win);
    const lines = text.split("\n").filter(l => l.trim().startsWith("{"));
    messages = [];
    for (const line of lines) {
      let rec: any;
      try { rec = JSON.parse(line); } catch { continue; }
      const ts = rec.timestamp ?? "";
      if (rec.type === "user") {
        const content = rec.message?.content;
        if (typeof content === "string") {
          // Служебные slash-команды и local-command обёртки не показываем в ленте — это не разговор,
          // а управление (смена модели через кнопку/TUI, переименование). stripNoise убирает
          // <local-command-*>, <command-*> обёртки; если после стрипа пусто ИЛИ остался голый
          // /model|/rename — пропускаем запись целиком. Юзер видит результат (label / title), не команду.
          const cleaned = stripNoise(content);
          if (!cleaned || /^\s*\/(model|rename|exit)\b/i.test(cleaned)) continue;
          messages.push({ role: "user", text: cleaned, ts });
        } else if (Array.isArray(content)) {
          const texts: string[] = [];
          for (const item of content) {
            if (item?.type === "text" && typeof item.text === "string") texts.push(item.text);
            else if (item?.type === "tool_result") messages.push({ role: "tool", text: compactToolResult(item), ts });
          }
          if (texts.length) {
            const joined = stripNoise(texts.join("\n"));
            if (joined && !/^\s*\/(model|rename)\b/i.test(joined)) {
              messages.push({ role: "user", text: joined, ts });
            }
          }
        }
      } else if (rec.type === "assistant") {
        const content = rec.message?.content;
        if (Array.isArray(content)) {
          for (const item of content) {
            if (item?.type === "text" && typeof item.text === "string" && item.text.trim().length) {
              messages.push({ role: "assistant", text: item.text, ts });
            } else if (item?.type === "tool_use" && item?.name === "AskUserQuestion") {
              // Render AskUserQuestion as a structured "question" message — frontend shows clickable options
              const q = item?.input?.questions?.[0];
              if (q && typeof q.question === "string" && Array.isArray(q.options)) {
                messages.push({
                  role: "question",
                  text: q.question,
                  ts,
                  question: {
                    toolUseId: item.id,
                    question: q.question,
                    header: q.header,
                    multiSelect: !!q.multiSelect,
                    options: q.options.map((o: any) => ({ label: String(o.label ?? ""), description: o.description })),
                    answered: false,
                  },
                });
              }
            } else if (item?.type === "tool_use") {
              messages.push({ role: "tool", text: compactToolUse(item), ts });
            }
          }
        }
      }
    }
    // Pass 2: mark questions as answered if a matching tool_result is present in the same window
    // (Re-scan the source lines to find tool_results whose tool_use_id matches a question.)
    const answers = new Map<string, string>(); // toolUseId → answer label
    for (const line of lines) {
      let rec: any;
      try { rec = JSON.parse(line); } catch { continue; }
      if (rec.type !== "user") continue;
      const c = rec.message?.content;
      if (!Array.isArray(c)) continue;
      for (const item of c) {
        if (item?.type === "tool_result" && typeof item.tool_use_id === "string") {
          // tool_result content may be string with answer info; also rec.toolUseResult.answers
          let ans = "";
          const txt = typeof item.content === "string" ? item.content
                    : Array.isArray(item.content) ? item.content.map((x: any) => x?.text ?? "").join("") : "";
          const m = txt.match(/"([^"]+)"="([^"]+)"/);
          if (m) ans = m[2];
          if (!ans && rec.toolUseResult?.answers) {
            const vals = Object.values(rec.toolUseResult.answers);
            if (vals.length) ans = String(vals[0]);
          }
          if (ans) answers.set(item.tool_use_id, ans);
          else answers.set(item.tool_use_id, "(answered)");
        }
      }
    }
    for (const m of messages) {
      if (m.role === "question" && m.question) {
        const a = answers.get(m.question.toolUseId);
        if (a) { m.question.answered = true; m.question.answeredWith = a === "(answered)" ? undefined : a; }
      }
    }
    if (win >= totalSize) break;
    win *= 4;
  }
  return messages.slice(-50);
}

const APPLESCRIPT_BODY = `on run argv
  set ttyArg to item 1 of argv
  set actionArg to item 2 of argv
  set msgArg to ""
  if (count of argv) > 2 then set msgArg to item 3 of argv
  set targetTty to "/dev/" & ttyArg

  -- Pre-load clipboard as a manual fallback
  if actionArg is "send" then
    try
      set the clipboard to msgArg
    end try
  end if

  try
    tell application "iTerm"
      if it is running then
        repeat with w in windows
          repeat with t in tabs of w
            repeat with s in sessions of t
              try
                if (tty of s) is targetTty then
                  if actionArg is "focus" then
                    -- iTerm2: select у session переключает tab, select у window
                    -- поднимает окно. set frontmost для window бросает AppleEvent
                    -- handler failure (в отличие от Terminal.app).
                    tell s to select
                    tell w to select
                    activate
                  else if actionArg is "send" then
                    -- Критично: write text по умолчанию дописывает LF (0x0A), а TUI
                    -- Claude Code в raw-режиме принимает за Enter только CR (0x0D).
                    -- LF попадает в буфер ввода как перенос строки: текст виден
                    -- в промпте, но не отправляется. Поэтому текст шлём с newline no,
                    -- а submit делаем явным CR. Второй CR с паузой — страховка на
                    -- длинной вставке, когда TUI ещё не успел дочитать буфер;
                    -- на пустой строке лишний CR TUI игнорирует.
                    tell s to write text msgArg newline no
                    delay 0.25
                    tell s to write text (ASCII character 13) newline no
                    delay 0.35
                    tell s to write text (ASCII character 13) newline no
                  end if
                  return "iTerm"
                end if
              end try
            end repeat
          end repeat
        end repeat
      end if
    end tell
  end try

  try
    tell application "Terminal"
      if it is running then
        -- Развернуть свёрнутые окна — AppleScript не видит tabs минимизированных окон.
        repeat with w in windows
          try
            if miniaturized of w then set miniaturized of w to false
          end try
        end repeat
        repeat with w in windows
          try
          -- Skip "зомби-окна": если у окна нет tabs или = 0 — пропускаем сразу,
          -- не пытаемся вычитать tty (это бросает ошибку и тратит iteration time).
          set tabCount to 0
          try
            set tabCount to count of tabs of w
          end try
          if tabCount > 0 then
          repeat with t in tabs of w
            try
              if (tty of t) is targetTty then
                if actionArg is "focus" then
                  set selected of t to true
                  set frontmost of w to true
                  activate
                else if actionArg is "send" then
                  -- Race-condition guard: после set selected Terminal асинхронно переключает
                  -- активный tab. Если параллельно идёт другой /send в другой tab — наш
                  -- do script может попасть в чужую вкладку. Подтверждаем что активный
                  -- tab именно наш ПЕРЕД do script. До 2 ретраев.
                  set selected of t to true
                  set frontmost of w to true
                  set attempts to 0
                  repeat
                    delay 0.2
                    set activeTty to ""
                    try
                      set activeTty to tty of (selected tab of w)
                    end try
                    if activeTty is targetTty then exit repeat
                    set attempts to attempts + 1
                    if attempts ≥ 2 then
                      -- Не смогли удержать активность за 2 попытки — отказ (вместо отправки в чужой tab)
                      return "race"
                    end if
                    set selected of t to true
                    set frontmost of w to true
                  end repeat
                  do script msgArg in t
                  -- Multi-line paste leaves claude REPL waiting; an extra empty Enter commits it.
                  delay 0.15
                  do script "" in t
                end if
                return "Terminal"
              end if
            end try
          end repeat
          end if
          end try
        end repeat
      end if
    end tell
  end try

  return "none"
end run`;

// cwdArg приходит УЖЕ shell-escaped (\ перед пробелами, кавычками, кириллицей передаётся as-is).
// AppleScript `quoted form of` ломается на кириллице (macOS bug), поэтому квотирование делаем на Bun-стороне.
const RESTORE_SCRIPT_TERMINAL = `on run argv
  set cmd to item 1 of argv
  set showWindow to ((item 2 of argv) is "show")
  tell application "Terminal"
    set newTab to do script cmd
    set sessionTty to tty of newTab
    if showWindow then activate
  end tell
  if not showWindow then
    delay 0.5
    try
      tell application "System Events" to set visible of process "Terminal" to false
    end try
  end if
  return sessionTty
end run`;

// iTerm2 версия: ВАЖНО — `create tab with default profile command "..."` вешает AppleScript
// с -1712 (AppleEvent timeout). Двухшаговый подход (create tab БЕЗ command, потом write text)
// работает моментально.
const RESTORE_SCRIPT_ITERM = `on run argv
  set cmd to item 1 of argv
  set showWindow to ((item 2 of argv) is "show")
  tell application "iTerm"
    if (count of windows) = 0 then
      set newWindow to create window with default profile
      set newSession to current session of current tab of newWindow
    else
      tell current window
        create tab with default profile
      end tell
      set newSession to current session of current tab of current window
    end if
    set sessionTty to tty of newSession
    tell newSession to write text cmd
    if showWindow then activate
  end tell
  if not showWindow then
    delay 0.5
    try
      tell application "System Events" to set visible of process "iTerm2" to false
    end try
  end if
  return sessionTty
end run`;

function restoreScript(): string {
  return preferredTerm() === "iTerm2" ? RESTORE_SCRIPT_ITERM : RESTORE_SCRIPT_TERMINAL;
}

// Shell-escape строки для использования в bash (одинарные кавычки + literal escape).
// Работает с любыми символами включая кириллицу — в отличие от AppleScript `quoted form of`.
function shellEscape(s: string): string {
  return "'" + s.replace(/'/g, "'\\''") + "'";
}

// Найти РЕАЛЬНЫЙ cwd для `claude --resume <sid>` — тот, чей slug совпадает с папкой jsonl.
// Claude Code 2.1.121 quirk: `claude --resume` работает только из cwd совпадающего со slug jsonl,
// slug фиксируется по cwd в момент ПЕРВОГО запуска сессии и не меняется при cd.
// Если запустить из другого cwd — "No conversation found with session ID".
// Как Claude Code кодирует cwd → slug директории jsonl'а:
// любой символ вне [a-zA-Z0-9] заменяется на '-'. Обратное декодирование НЕ однозначно
// (для путей с кириллицей/подчёркиваниями). Правильный способ — искать cwd, чей
// encode совпадает со slug, идя от hint-cwd вверх по дереву.
function encodeSlug(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, "-");
}

async function findSlugCwdForSid(sid: string, fallbackCwd: string): Promise<string> {
  try {
    const projectsDir = join(homedir(), ".claude", "projects");
    const dirs = await readdir(projectsDir);
    for (const d of dirs) {
      const candidate = join(projectsDir, d, sid + ".jsonl");
      try {
        await stat(candidate);
        // 1) Идём от fallbackCwd вверх по parent'ам — ищем совпадение encode == slug.
        // Только абсолютный путь: у замороженной карточки cwd бывает "unknown", а
        // dirname("unknown") = "." и dirname(".") = "." — вечный цикл вешал сервер (17.11).
        if (fallbackCwd.startsWith("/")) {
          for (let p = fallbackCwd; p && p !== "/"; p = dirname(p)) {
            if (encodeSlug(p) === d) return p;
          }
        }
        if (encodeSlug("/") === d) return "/";
        // 2) Fallback #1: cwd из первой user-записи jsonl (там правильный cwd
        //    оригинальной сессии, а не браузерный fallback).
        try {
          const head = await readHead(candidate, 32 * 1024);
          for (const line of head.split("\n")) {
            if (!line.trim().startsWith("{")) continue;
            try {
              const rec = JSON.parse(line);
              const c = typeof rec.cwd === "string" ? rec.cwd : "";
              if (c && c.startsWith("/")) {
                for (let p = c; p && p !== "/"; p = dirname(p)) {
                  if (encodeSlug(p) === d) return p;
                }
              }
            } catch {}
          }
        } catch {}
        // 3) Fallback #2: старая (сломанная для кириллицы) логика — split('-').
        //    Оставляем как последнюю линию защиты; для чистых ASCII путей работает.
        const parts = d.replace(/^-/, "").split("-");
        const candidateCwd = "/" + parts.join("/");
        try {
          const s = await stat(candidateCwd);
          if (s.isDirectory()) return candidateCwd;
        } catch {}
      } catch {}
    }
  } catch {}
  return fallbackCwd;
}

const restoringSessions = new Set<string>();
const closingSessions = new Set<string>();
const switchingSessions = new Set<string>();

async function restoreSession(sessionId: string, cwd: string, title?: string, forceClaude = false): Promise<{ ok: boolean; error?: string }> {
  if (closingSessions.has(sessionId)) return { ok: false, error: "Сессия ещё закрывается" };
  if (switchingSessions.has(sessionId)) return { ok: false, error: "Агент переключается" };
  if (restoringSessions.has(sessionId)) return { ok: false, error: "Сессия уже запускается" };
  restoringSessions.add(sessionId);
  try {
    const state = getSessionAgentState(sessionId);
    if (!forceClaude && state && state.agent !== "claude") {
      if (await verifyExternalTty(sessionId)) return { ok: false, error: "Сессия уже открыта" };
      const meta = sessionMeta.get(sessionId);
      const override = sessionModelOverride.get(sessionId);
      const model = override && override.at > state.switchedAtMs ? override.model : undefined;
      const launch = await prepareAgentResume(sessionId, title ?? "", meta?.jsonlPath ?? "", model);
      const launchedAtMs = Date.now();
      const tty = await openRestoreTab(launch.command);
      for (let attempt = 0; attempt < 20; attempt++) {
        const live = (await findLiveExternalProcs()).find(proc => proc.tty === tty && proc.agent === state.agent);
        if (live) {
          setSessionAgentState(sessionId, {
            ...state, tty, pid: live.pid, handoffPath: launch.handoffPath, launchedAtMs,
            resume: state.agent === "agy" ? state.resume : undefined,
          });
          if (state.agent === "agy" && !state.resume?.sessionId) {
            recordAgentEvent(sessionId, "Antigravity запущен с файлом передачи: ID предыдущей переписки не найден");
          }
          return { ok: true };
        }
        await Bun.sleep(250);
      }
      return { ok: false, error: `${AGENTS[state.agent].label} не запустился. Подробности во вкладке терминала` };
    }
    return await restoreClaudeSession(sessionId, cwd, title);
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  } finally {
    restoringSessions.delete(sessionId);
  }
}

async function exitAntigravity(tty: string): Promise<string | undefined> {
  const result = await controlTerminal(tty, "send", "/exit");
  if (result.stderr || result.result === "none") return;
  for (let attempt = 0; attempt < 12; attempt++) {
    if (!(await findLiveExternalProcs()).some(proc => proc.tty === tty && proc.agent === "agy")) {
      tuiContentsCache.at = 0;
      const contents = (await readAllTerminalContents(new Set([tty]))).get(tty) ?? "";
      return [...contents.matchAll(/^\s*agy\s+--conversation(?:=|\s+)([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\s*$/gim)].at(-1)?.[1];
    }
    await Bun.sleep(200);
  }
}

async function restoreClaudeSession(sessionId: string, cwd: string, title?: string): Promise<{ ok: boolean; error?: string }> {
  // Найти правильный slug-cwd для этого sid (jsonl может лежать не в browser'ном cwd).
  const slugCwd = await findSlugCwdForSid(sessionId, cwd);
  // Экранируем в bash (не через AppleScript `quoted form of` — оно ломается на кириллице).
  const knownJsonl = join(PROJECTS_DIR, encodeSlug(slugCwd), sessionId + ".jsonl");
  const jsonlPath = sessionMeta.get(sessionId)?.jsonlPath || (existsSync(knownJsonl) ? knownJsonl : undefined);
  const last = jsonlPath ? await readStatus(jsonlPath) : null;
  const savedModel = claudeResumeModel(sessionId, last);
  // Поднимаем сессию с той моделью которую юзер выбрал в дашборде — без --model claude
  // возьмёт дефолт из settings.json и выбор потеряется при каждом wake/restore.
  const isNewStandalone = !jsonlPath && getSessionAgentState(sessionId)?.standalone;
  const command = agentLaunchCommand("claude", slugCwd, {
    sessionId: isNewStandalone ? undefined : sessionId,
    newClaudeId: isNewStandalone ? sessionId : undefined,
    title: title?.replace(/[\r\n]/g, "").trim().slice(0, 80),
    model: savedModel && /^claude-[a-z0-9.-]+$/.test(savedModel) ? savedModel : undefined,
  });
  await openRestoreTab(command);
  requestTabReap(30 * 1000);
  return { ok: true };
}

function claudeResumeModel(sessionId: string, last: StatusInfo | null): string | undefined {
  const saved = sessionModelOverride.get(sessionId);
  return saved?.model.startsWith("claude-") && saved.at >= (last?.modelAt ?? 0)
    ? saved.model : last?.model;
}

async function openRestoreTab(command: string, showWindow = false): Promise<string> {
  const args = ["osascript", "-e", restoreScript(), "--", command, showWindow ? "show" : ""];
  const proc = Bun.spawn(args, {
    stdout: "pipe",
    stderr: "pipe",
  });
  const timer = setTimeout(() => proc.kill(), 15000);
  try {
    const [out, err, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    const tty = out.trim().match(/^\/dev\/(ttys\d+)$/)?.[1];
    if (exitCode !== 0 || !tty) throw new Error(err.trim() || "Не удалось открыть вкладку терминала");
    return tty;
  } finally {
    clearTimeout(timer);
  }
}

// Отправка реальных нажатий клавиш в TUI-модал (AskUserQuestion и т.п.) — paste не работает,
// модал ждёт стрелки/Enter. Через System Events key code (layout-independent: 125=down, 36=return).
// === TUI screen-scrape: читать visible-contents Terminal-вкладок для детекта живого AskUserQuestion-модала ===
// Claude Code НЕ пишет AskUserQuestion в jsonl, пока пользователь не ответит. Чтобы показать модал в дашборде
// до ответа, надо парсить visible-text из Terminal.app.
const TUI_SCRAPE_TTL_MS = 4000;
let tuiContentsCache: { at: number; byTty: Map<string, string> } = { at: 0, byTty: new Map() };

// Selective scrape: если передан targetTtys, AppleScript обрабатывает только эти вкладки.
// Без targetTtys — все вкладки (legacy для debug/tui-mirror endpoints).
// Экономит огромную нагрузку: вместо 15 tabs scrape per snapshot, только 2-3 активных.
async function readAllTerminalContents(targetTtys?: Set<string>): Promise<Map<string, string>> {
  // Если запрашиваются конкретные tty и все они есть в кэше свежими — возвращаем сразу
  if (targetTtys && targetTtys.size > 0 && Date.now() - tuiContentsCache.at < TUI_SCRAPE_TTL_MS) {
    const have = new Map<string, string>();
    let allCached = true;
    for (const t of targetTtys) {
      const v = tuiContentsCache.byTty.get(t);
      if (v !== undefined) have.set(t, v);
      else { allCached = false; break; }
    }
    if (allCached) return have;
  }
  if (!targetTtys && Date.now() - tuiContentsCache.at < TUI_SCRAPE_TTL_MS) return tuiContentsCache.byTty;
  // ВАЖНО: берём `history of t` но обрезаем в AppleScript до последних 6000 символов.
  // Без timeout-блоков AppleEvent ждал по умолчанию 60s и одна большая вкладка валила всю операцию
  // (ошибка -1712). Сейчас на каждый tab даём 8s, на всю операцию 60s — если кто-то висит,
  // остальные tabs всё равно обработаются.
  // Если есть target tty — формируем фильтр-список как литерал AppleScript-массива
  const ttyFilterScript = targetTtys && targetTtys.size > 0
    ? `set targetSet to {${[...targetTtys].map(t => `"/dev/${t}"`).join(", ")}}\nset useFilter to true\n`
    : `set targetSet to {}\nset useFilter to false\n`;
  const termApp = preferredTerm();
  const scrapeIterm = `tell application "iTerm"
  if it is running then
    repeat with w in windows
      try
        repeat with t in tabs of w
          try
            with timeout of 8 seconds
              repeat with s in sessions of t
                try
                  set ttyStr to tty of s
                  set shouldRead to true
                  if useFilter then
                    set shouldRead to false
                    repeat with target in targetSet
                      if ttyStr is (target as string) then
                        set shouldRead to true
                        exit repeat
                      end if
                    end repeat
                  end if
                  if shouldRead then
                    set cont to contents of s
                    set contLen to length of cont
                    if contLen > 6000 then
                      set cont to text (contLen - 5999) thru contLen of cont
                    end if
                    set acc to acc & sepStart & ttyStr & "|||CONTENT|||" & cont & sepEnd
                  end if
                end try
              end repeat
            end timeout
          end try
        end repeat
      end try
    end repeat
  end if
end tell`;
  const scrapeTerminal = `tell application "Terminal"
  if it is running then
    repeat with w in windows
      try
        repeat with i from 1 to (count of tabs of w)
          try
            with timeout of 8 seconds
              set t to tab i of w
              set ttyStr to tty of t
              set shouldRead to true
              if useFilter then
                set shouldRead to false
                repeat with target in targetSet
                  if ttyStr is (target as string) then
                    set shouldRead to true
                    exit repeat
                  end if
                end repeat
              end if
              if shouldRead then
                set hist to history of t
                set histLen to length of hist
                if histLen > 6000 then
                  set cont to text (histLen - 5999) thru histLen of hist
                else
                  set cont to hist
                end if
                set acc to acc & sepStart & ttyStr & "|||CONTENT|||" & cont & sepEnd
              end if
            end timeout
          end try
        end repeat
      end try
    end repeat
  end if
end tell`;
  const script = `set sepStart to "|||TTYSTART|||"
set sepEnd to "|||TTYEND|||"
set acc to ""
${ttyFilterScript}
with timeout of 60 seconds
${termApp === "iTerm2" ? scrapeIterm : scrapeTerminal}
end timeout
return acc`;
  const proc = Bun.spawn(["osascript", "-e", script], { stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  await proc.exited;
  if (err.trim()) console.error("[tui-scrape] stderr:", err.trim().slice(0, 200));
  const byTty = new Map<string, string>();
  const blocks = out.split("|||TTYSTART|||").slice(1);
  for (const block of blocks) {
    const endIdx = block.indexOf("|||TTYEND|||");
    if (endIdx < 0) continue;
    const body = block.slice(0, endIdx);
    const sepIdx = body.indexOf("|||CONTENT|||");
    if (sepIdx < 0) continue;
    const ttyPath = body.slice(0, sepIdx).trim();
    const text = body.slice(sepIdx + "|||CONTENT|||".length);
    const ttyShort = ttyPath.replace(/^\/dev\//, "");
    byTty.set(ttyShort, text);
  }
  // При selective scrape — мерджим в существующий кэш, при full — заменяем
  if (targetTtys && targetTtys.size > 0) {
    for (const [k, v] of byTty) tuiContentsCache.byTty.set(k, v);
    tuiContentsCache.at = Date.now();
    return byTty;  // возвращаем только то что scrape'или
  } else {
    tuiContentsCache = { at: Date.now(), byTty };
    return byTty;
  }
}

// Парсит из visible-text Claude Code TUI модал AskUserQuestion.
// Шаблон:
//   <header (опц.)>
//   <question text>
//   1. <label1>
//      <desc1?>
//   2. <label2>
//   ...
//   N. Chat about this    ← это всегда последний пункт, escape hatch, в options не включаем
//   Enter to select | ↑/↓ to navigate | Esc to cancel
function parseTuiModal(text: string): OpenQuestion | null {
  if (!text) return null;
  const MODAL_FOOTER_RE = /Enter to (?:select|confirm|submit|choose|continue)|Press enter to (?:confirm|select|submit|continue)|tab to add notes|to navigate|Esc to (?:cancel|reject|dismiss|interrupt)|↑\/?↓\s*(?:select|navigate)|↵\s*(?:choose|confirm|save|submit)|\besc\s+cancel\b/i;
  const hasSubmitReview = /Ready to submit your answers/i.test(text) && /Submit answers/i.test(text);
  const rawLines = text.split(/\r?\n/);
  const trustLines = rawLines.map(line => line.trim()).filter(Boolean);
  if (/^(?:auto|default|plan|accept.edits)\s*·\s*\S/i.test(trustLines.at(-1) ?? "")) trustLines.pop();
  const [trustQuestion, trustDetail, yes, no, trustFooter] = trustLines.slice(-5);
  if (/^Do you trust the contents of this project\?$/i.test(trustQuestion ?? "") &&
      /^Antigravity CLI requires permission/i.test(trustDetail ?? "") &&
      /^(?:>\s*)?Yes, I trust this folder$/i.test(yes ?? "") &&
      /^(?:>\s*)?No, exit$/i.test(no ?? "") && /Navigate · enter Confirm$/i.test(trustFooter ?? "")) {
    return {
      toolUseId: "tui-agy-project-trust",
      question: "Доверять этой рабочей папке в Antigravity?",
      multiSelect: false,
      options: [{ label: "Да, доверять папке", tuiNum: 1 }, { label: "Нет, выйти", tuiNum: 2 }],
      answered: false,
      selectedIdx: no.startsWith(">") ? 2 : 1,
    };
  }
  const isSeparator = (l: string) => /^[─━═║│┃╮╭╯╰┌┐└┘╲╱]+$/.test(l);
  const optionRe = /^([›❯>●▸▶→])?\s*(?:\[(\d+)\]|(\d+)[.)])\s+(.+?)\s*$/;
  const idleOrTurnBelowRe = /^(?:[❯›>](?:\s*|\s+Ask Codex.*|\s+Type a message.*)$|✔\s+You approved|✗\s+You |▸?\s*Worked for \d+)/i;

  let markerIdx = -1;
  let markerLineText = "";
  let nonEmptyBelow = 0;
  let sawIdleBelow = false;
  for (let i = rawLines.length - 1; i >= 0; i--) {
    const trimmed = rawLines[i].replace(/\u00a0/g, " ").trim();
    if (!trimmed) continue;
    if (isSeparator(trimmed)) continue;
    const unboxed = trimmed.replace(/^[│┃]\s*|\s*[│┃]$/g, "").trim();
    if (MODAL_FOOTER_RE.test(trimmed)) {
      if (!sawIdleBelow && nonEmptyBelow <= 8) {
        markerIdx = i;
        markerLineText = trimmed;
      }
      break;
    }
    if (idleOrTurnBelowRe.test(unboxed)) {
      sawIdleBelow = true;
      break;
    }
    nonEmptyBelow++;
    if (nonEmptyBelow > 12) break;
  }

  // Submit Review screen — нав-маркера нет, используем последнюю строку с опцией «2. Cancel» как anchor
  if (markerIdx < 0 && hasSubmitReview && !sawIdleBelow) {
    for (let i = rawLines.length - 1; i >= 0; i--) {
      if (/^\s*2\.\s+Cancel\s*$/i.test(rawLines[i])) { markerIdx = i + 1; break; }
    }
  }

  // Fallback для TUI-меню без текстовой футер-подсказки (например Antigravity / Kimi с курсором ›/❯/▸/▶/→ у опции внизу экрана)
  if (markerIdx < 0 && !sawIdleBelow) {
    let seenNonEmpty = 0;
    let lastOptIdx = -1;
    let sawActiveCursor = false;
    let optCount = 0;
    for (let i = rawLines.length - 1; i >= 0; i--) {
      const trimmed = rawLines[i].replace(/\u00a0/g, " ").trim();
      if (!trimmed || isSeparator(trimmed)) continue;
      const unboxed = trimmed.replace(/^[│┃]\s*|\s*[│┃]$/g, "").trim();
      if (idleOrTurnBelowRe.test(unboxed)) break;
      const om = optionRe.exec(trimmed);
      if (om) {
        if (lastOptIdx < 0) lastOptIdx = i;
        optCount++;
        const optNum = parseInt(om[2] || om[3], 10);
        if (om[1] && /[›❯▸▶→]/.test(om[1])) sawActiveCursor = true;
        if (optNum === 1) break;
        continue;
      }
      if (lastOptIdx >= 0) break;
      seenNonEmpty++;
      if (seenNonEmpty > 5) break;
    }
    if (lastOptIdx >= 0 && optCount >= 2 && sawActiveCursor) {
      markerIdx = lastOptIdx + 1;
    }
  }
  if (markerIdx < 0) return null;

  // Pass 1: найти все строки опций над маркером (в обратном порядке, останавливаемся на «1.» / «[1]»)
  const optionLineIndices: number[] = [];
  let firstOptLine = -1;
  let sawBracketOpt = false;
  for (let i = markerIdx - 1; i >= 0 && i > markerIdx - 60; i--) {
    const trimmed = rawLines[i].trim();
    if (!trimmed) continue;
    if (isSeparator(trimmed)) continue;
    const om = optionRe.exec(trimmed);
    if (om) {
      optionLineIndices.unshift(i);
      firstOptLine = i;
      if (om[2]) sawBracketOpt = true;
      const optNum = parseInt(om[2] || om[3], 10);
      if (optNum === 1) break;
      continue;
    }
    if (optionLineIndices.length > 0) {
      const rawLine = rawLines[i];
      const leading = rawLine.length - rawLine.replace(/^\s+/, "").length;
      const firstCh = trimmed.charAt(0);
      const looksDesc = leading >= 4 || /[a-zA-Zа-яА-ЯёЁ]/.test(firstCh);
      if (looksDesc) continue;
      break;
    }
  }
  if (optionLineIndices.length < 1) return null;

  // Pass 2: для каждой опции собрать label + description + признак активного курсора
  const opts: { num: number; label: string; description?: string; hasCursor?: boolean }[] = [];
  for (let k = 0; k < optionLineIndices.length; k++) {
    const optIdx = optionLineIndices[k];
    const nextOptIdx = (k + 1 < optionLineIndices.length) ? optionLineIndices[k + 1] : markerIdx;
    const labelMatch = optionRe.exec(rawLines[optIdx].trim());
    if (!labelMatch) continue;
    const descLines: string[] = [];
    for (let j = optIdx + 1; j < nextOptIdx; j++) {
      const trimmed = rawLines[j].trim();
      if (!trimmed) continue;
      if (isSeparator(trimmed)) continue;
      descLines.push(trimmed);
    }
    const cleanedLabel = labelMatch[4]
      .replace(/^[›❯>●▸▶→]\s*/, "")
      .replace(/^\[[\s✔☑✓☐x✗]\]\s*/u, "")
      .trim();
    opts.push({
      num: parseInt(labelMatch[2] || labelMatch[3], 10),
      label: cleanedLabel,
      description: descLines.join(" ").trim() || undefined,
      hasCursor: !!labelMatch[1],
    });
  }

  const isCodexQuestionFooter = /tab to add notes|enter to submit answer|esc to interrupt/i.test(markerLineText);
  const isKimiApprovalFooter = /↑\/↓\s*select\s*·.*↵\s*confirm|Type feedback\s*·\s*↵\s*submit/i.test(markerLineText);
  const isKimiQuestionFooter = !isKimiApprovalFooter && /↵\s*(?:choose|confirm|save)|tab switch\s+esc cancel/i.test(markerLineText);
  let modalKind: OpenQuestion["modalKind"] = isCodexQuestionFooter
    ? "codex-question"
    : (isKimiApprovalFooter
        ? "kimi-approval"
        : ((sawBracketOpt || isKimiQuestionFooter)
            ? (/1\/2\s+choose.*↵\s*confirm/i.test(markerLineText) ? "kimi-question-submit" : "kimi-question")
            : undefined));

  const filtered = opts
    .filter(o => !/^Chat about this$/i.test(o.label))
    .map(o => {
      let lbl = o.label;
      let desc = o.description;
      if (modalKind === "codex-question" && !desc) {
        const twoCol = lbl.match(/^(.+?)\s{2,}(.+)$/);
        if (twoCol) {
          lbl = twoCol[1].trim();
          desc = twoCol[2].trim();
        }
      }
      const next = { ...o, label: lbl, description: desc };
      if (/^Type something\.?$/i.test(lbl)) return { ...next, label: "Свой вариант…", isFreeText: true };
      if ((modalKind === "kimi-question") && /^Other$/i.test(lbl)) return { ...next, label: "Свой вариант (Other)…", isFreeText: true };
      if ((modalKind === "codex-question") && /^None of the above$/i.test(lbl)) return { ...next, isFreeText: true };
      if (/^(?:Reject with feedback|Revise)$/i.test(lbl)) return { ...next, isFreeText: true };
      return next;
    });
  if (filtered.length < 1) return null;

  const cursorPos = filtered.findIndex(o => o.hasCursor);
  const selectedIdx = cursorPos >= 0 ? cursorPos + 1 : 1;

  // Pass 3a: проверяем, не блок ли это запроса разрешения на команду/правку/права (Codex / Kimi ApprovalPanel / Claude / Agy)
  const APPROVAL_TITLE_RE = /^(?:Would you like to .+\?|Allow .+\?|Approve .+\?|Do you want to (?:run|execute|make|allow|grant|proceed|apply|edit|delete|create).*\?|Run (?:the following )?command\??|Apply (?:these )?changes\??)$/i;
  const KIMI_APPROVAL_HEAD_RE = /^▶\s+(.+)$/;
  const turnBoundaryRe = /^(?:[•●✔✗▸]\s+(?:Worked for|You approved|You did not|Ran |\d+ tool calls)|[›❯]\s+\S)/i;
  let approvalTitleIdx = -1;
  let approvalTitle = "";
  for (let i = firstOptLine - 1; i >= 0 && i > firstOptLine - 55; i--) {
    const cleaned = rawLines[i].replace(/^[\s│┃╮╭]+|[\s│┃╯╰]+$/g, "").trim();
    if (!cleaned || isSeparator(cleaned)) continue;
    if (turnBoundaryRe.test(cleaned)) break;
    const kimiHead = KIMI_APPROVAL_HEAD_RE.exec(cleaned);
    if (kimiHead) {
      approvalTitleIdx = i;
      approvalTitle = kimiHead[1].trim();
      modalKind = "kimi-approval";
      break;
    }
    if (APPROVAL_TITLE_RE.test(cleaned)) {
      approvalTitleIdx = i;
      approvalTitle = cleaned;
      if (!modalKind) modalKind = "codex";
      break;
    }
  }

  let question = "";
  let header: string | undefined;
  let isMultiTab = false;
  let kimiAutoSubmit: boolean | undefined;

  if (approvalTitleIdx >= 0) {
    let envVal = "";
    let reasonVal = "";
    const detailLines: string[] = [];
    for (let j = approvalTitleIdx + 1; j < firstOptLine; j++) {
      const stripped = rawLines[j].replace(/^[\s│┃]{0,2}/, "").replace(/[\s│┃]+$/, "");
      const t = stripped.trim();
      if (isSeparator(t)) continue;
      const envM = t.match(/^Environment:\s*(.+)$/i);
      if (envM && detailLines.length === 0) { envVal = envM[1].trim(); continue; }
      const reasonM = t.match(/^Reason:\s*(.+)$/i);
      if (reasonM && detailLines.length === 0) { reasonVal = reasonM[1].trim(); continue; }
      if (!t && detailLines.length === 0) continue;
      detailLines.push(stripped);
    }
    while (detailLines.length > 0 && !detailLines[detailLines.length - 1].trim()) detailLines.pop();
    header = envVal ? `Запрос разрешения · ${envVal}` : "Запрос разрешения";
    question = reasonVal ? `${approvalTitle}\n${reasonVal}` : approvalTitle;
    if (detailLines.length > 0) {
      question += "\n\n```sh\n" + detailLines.join("\n") + "\n```";
    }
  } else {
    // Pass 3b: стандартный опрос (AskUserQuestion / Kimi QuestionDialog / Codex request_user_input)
    let questionFallback = "";
    let questionLineIdx = -1;
    for (let i = firstOptLine - 1; i >= 0 && i > firstOptLine - 25; i--) {
      const rawLine = rawLines[i];
      const cleaned = rawLine.replace(/^[\s│┃╮╭]+|[\s│┃╯╰]+$/g, "").trim();
      if (!cleaned) {
        if (question || questionFallback) {
          if (rawLines[i - 1] && rawLines[i - 1].trim()) continue;
          break;
        }
        continue;
      }
      if (isSeparator(cleaned)) continue;
      if (turnBoundaryRe.test(cleaned)) break;
      const leading = rawLine.length - rawLine.replace(/^\s+/, "").length;
      if (leading >= 8) continue;
      const normQ = cleaned.replace(/^\?\s+/, "").trim();
      if ((cleaned.startsWith("? ") || normQ.endsWith("?")) && !question) {
        question = normQ;
        questionLineIdx = i;
        break;
      }
      if (!questionFallback) {
        questionFallback = normQ;
        questionLineIdx = i;
      }
    }
    if (!question) question = questionFallback;
    if (!question) return null;

    for (let i = questionLineIdx - 1; i >= 0 && i > questionLineIdx - 10; i--) {
      const cleaned = rawLines[i].replace(/^[\s│┃╮╭]+|[\s│┃╯╰]+$/g, "").trim();
      if (!cleaned) continue;
      if (isSeparator(cleaned)) continue;
      if (/^question$/i.test(cleaned)) continue;
      if (modalKind === "kimi-question" || modalKind === "kimi-question-submit") {
        kimiAutoSubmit = modalKind === "kimi-question" && !/\(○\)/.test(cleaned);
        header = cleaned.replace(/\s+Submit\s*$/i, "").trim() || "Опрос Kimi";
      } else {
        const hasNavArrows = /[←→]/.test(cleaned);
        const checkboxCount = (cleaned.match(/[☐☑✓✗▢▣]/g) || []).length;
        const hasSubmit = /\bSubmit\b/i.test(cleaned);
        if (hasNavArrows || checkboxCount >= 2 || hasSubmit) {
          isMultiTab = true;
          header = cleaned;
        } else {
          const dehead = cleaned.replace(/^[☐☑✓✗▢▣◯◉●○]\s*/, "").trim();
          if (dehead && dehead.length <= 60 && !dehead.endsWith("?")) {
            header = dehead;
          }
        }
      }
      break;
    }
    if (modalKind === "kimi-question" && kimiAutoSubmit === undefined) {
      kimiAutoSubmit = true;
    }
  }

  const normalize = (s: string) => s.trim().replace(/\s+/g, " ").toLowerCase();
  const sig = normalize(question) + "|" + filtered.slice(0, 3).map(o => normalize(o.label)).join("|");
  let h = 0;
  for (let i = 0; i < sig.length; i++) h = ((h << 5) - h + sig.charCodeAt(i)) | 0;
  const toolUseId = "tui-" + Math.abs(h).toString(36);
  const isSubmitReview = isMultiTab && filtered.some(o => /^(Submit answers|Cancel)$/i.test(o.label));
  return {
    toolUseId,
    question,
    header,
    multiSelect: false,
    options: filtered.map(o => ({ label: o.label, description: o.description, isFreeText: (o as any).isFreeText, tuiNum: o.num })),
    answered: false,
    isMultiTab,
    isSubmitReview,
    selectedIdx,
    modalKind,
    kimiAutoSubmit,
  };
}

async function getTuiQuestion(tty: string | null): Promise<OpenQuestion | null> {
  if (!tty) return null;
  const all = await readAllTerminalContents(new Set([tty]));
  const text = all.get(tty);
  if (!text) return null;
  return parseTuiModal(text);
}

// === macOS CGEvent: шлём keyboard events напрямую в процесс Terminal через CGEventPostToPid.
// Это позволяет инжектить клавиши БЕЗ переключения system-wide focus — Terminal не вылезает.
// Требует Accessibility-permission для процесса Bun (System Settings > Privacy & Security > Accessibility).
let cgSymbols: any = null;
let cfSymbols: any = null;
let cgLoadAttempted = false;
function loadCG(): boolean {
  if (cgLoadAttempted) return !!cgSymbols;
  cgLoadAttempted = true;
  try {
    const { dlopen, FFIType } = require("bun:ffi");
    cgSymbols = dlopen("/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics", {
      CGEventCreateKeyboardEvent: { args: [FFIType.ptr, FFIType.u16, FFIType.bool], returns: FFIType.ptr },
      CGEventPostToPid: { args: [FFIType.u32, FFIType.ptr], returns: FFIType.void },
      CGEventKeyboardSetUnicodeString: { args: [FFIType.ptr, FFIType.u64, FFIType.ptr], returns: FFIType.void },
    }).symbols;
    cfSymbols = dlopen("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation", {
      CFRelease: { args: [FFIType.ptr], returns: FFIType.void },
    }).symbols;
    return true;
  } catch (e) {
    console.error("[CG] load failed:", e);
    return false;
  }
}

function cgSendKey(pid: number, keyCode: number) {
  const down = cgSymbols.CGEventCreateKeyboardEvent(null, keyCode, true);
  cgSymbols.CGEventPostToPid(pid, down);
  cfSymbols.CFRelease(down);
  const up = cgSymbols.CGEventCreateKeyboardEvent(null, keyCode, false);
  cgSymbols.CGEventPostToPid(pid, up);
  cfSymbols.CFRelease(up);
}

function cgSendText(pid: number, text: string) {
  const { ptr } = require("bun:ffi");
  for (const char of text) {
    const codes: number[] = [];
    for (let i = 0; i < char.length; i++) codes.push(char.charCodeAt(i));
    const utf16 = new Uint16Array(codes);
    const buf = Buffer.from(utf16.buffer, utf16.byteOffset, utf16.byteLength);
    const down = cgSymbols.CGEventCreateKeyboardEvent(null, 0, true);
    cgSymbols.CGEventKeyboardSetUnicodeString(down, codes.length, ptr(buf));
    cgSymbols.CGEventPostToPid(pid, down);
    cfSymbols.CFRelease(down);
    const up = cgSymbols.CGEventCreateKeyboardEvent(null, 0, false);
    cgSymbols.CGEventKeyboardSetUnicodeString(up, codes.length, ptr(buf));
    cgSymbols.CGEventPostToPid(pid, up);
    cfSymbols.CFRelease(up);
  }
}

// Preferred terminal app: "Terminal" (default) или "iTerm2".
// Управляется через ~/.cc-dashboard/terminal.json = {"app":"iTerm2"}.
// Отсутствие файла или невалидное значение → "Terminal" (безопасный дефолт).
// APPLESCRIPT_BODY (send/focus по tty) и TAB_TITLES_SCRIPT читают ОБА терминала
// через try-fallback — они не зависят от preferredTerm(). preferredTerm() влияет
// только на CREATE-операции (открыть новую сессию, resume в новом окне, закрытие).
type TerminalApp = "Terminal" | "iTerm2";
let preferredTermCache: { app: TerminalApp; at: number } | null = null;
function preferredTerm(): TerminalApp {
  if (preferredTermCache && Date.now() - preferredTermCache.at < 5000) return preferredTermCache.app;
  let app: TerminalApp = "Terminal";
  try {
    const raw = readFileSync(join(homedir(), ".cc-dashboard", "terminal.json"), "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && parsed.app === "iTerm2") app = "iTerm2";
  } catch {}
  preferredTermCache = { app, at: Date.now() };
  return app;
}

// getTerminalPid() удалён — CGEvent-функции теперь ходят через selectTabForCGEvent(),
// который сам решает какой процесс (Terminal или iTerm2) содержит нужный tty и
// возвращает соответствующий pid. Preferred-app влияет только на порядок обхода
// (сначала preferred, потом второй).

// SELECT_TAB — см. UNIFIED_SELECT_TAB_SCRIPT ниже. Раньше было две константы
// (TERMINAL_SELECT_TAB_SCRIPT, ITERM_SELECT_TAB_SCRIPT), одна из которых
// выбиралась по preferredTerm(). Сейчас единый скрипт пробует ОБА и возвращает
// нашедшее приложение — это нужно чтобы CGEvent работал корректно когда часть
// сессий в Terminal.app, а часть в iTerm2.

// Универсальный SELECT_TAB — пробует ОБА терминала (по preferred сначала, потом второй).
// Нужно чтобы отправка CGEvent-клавиш работала правильно и когда юзер частично
// мигрировал: часть сессий в Terminal.app, часть в iTerm2. Возвращает:
//   "ok:Terminal" / "ok:iTerm2"  — вкладка выбрана в указанном приложении
//   "race:Terminal" / "race:iTerm2" — параллельный select, надо retry
//   "tty not found"              — ни там, ни там нет
const UNIFIED_SELECT_TAB_SCRIPT = `on run argv
  set targetTty to "/dev/" & (item 1 of argv)
  set firstApp to item 2 of argv
  -- Порядок обхода: сначала firstApp, потом второй.
  if firstApp is "iTerm2" then
    set apps to {"iTerm2", "Terminal"}
  else
    set apps to {"Terminal", "iTerm2"}
  end if
  repeat with appName in apps
    set an to appName as string
    if an is "iTerm2" then
      try
        tell application "iTerm"
          if it is running then
            repeat with w in windows
              try
                repeat with t in tabs of w
                  try
                    repeat with s in sessions of t
                      try
                        if (tty of s) is targetTty then
                          tell s to select
                          tell w to select
                          set attempts to 0
                          repeat
                            delay 0.2
                            set activeTty to ""
                            try
                              set activeTty to tty of (current session of current tab of w)
                            end try
                            if activeTty is targetTty then return "ok:iTerm2"
                            set attempts to attempts + 1
                            if attempts ≥ 2 then return "race:iTerm2"
                            tell s to select
                            tell w to select
                          end repeat
                        end if
                      end try
                    end repeat
                  end try
                end repeat
              end try
            end repeat
          end if
        end tell
      end try
    else
      try
        tell application "Terminal"
          if it is running then
            repeat with w in windows
              try
                set tabCount to 0
                try
                  set tabCount to count of tabs of w
                end try
                if tabCount > 0 then
                  repeat with t in tabs of w
                    try
                      if (tty of t) is targetTty then
                        set selected of t to true
                        set frontmost of w to true
                        set index of w to 1
                        set attempts to 0
                        repeat
                          delay 0.2
                          set activeTty to ""
                          try
                            set activeTty to tty of (selected tab of w)
                          end try
                          if activeTty is targetTty then return "ok:Terminal"
                          set attempts to attempts + 1
                          if attempts ≥ 2 then return "race:Terminal"
                          set selected of t to true
                          set frontmost of w to true
                        end repeat
                      end if
                    end try
                  end repeat
                end if
              end try
            end repeat
          end if
        end tell
      end try
    end if
  end repeat
  return "tty not found"
end run`;

// Асинхронный запуск osascript с жёстким таймаутом.
// Было Bun.spawnSync: пока AppleScript ждёт ответа от iTerm (а при занятом или
// подвисшем терминале это до 60 секунд таймаута AppleEvent), синхронный вызов
// держит event loop Bun — и дашборд целиком перестаёт отвечать, хотя процесс жив.
// Симптом: нажал «Разбудить» — весь дашборд лёг. Теперь ожидание не блокирует
// остальные запросы, а зависший osascript убивается по таймауту.
async function osaRun(args: string[], timeoutMs = 15000): Promise<string> {
  const proc = Bun.spawn(args, { stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => { try { proc.kill(); } catch {} }, timeoutMs);
  try {
    const out = await new Response(proc.stdout).text();
    await proc.exited;
    return out.trim();
  } catch {
    return "";
  } finally {
    clearTimeout(timer);
  }
}

// Уборка мёртвых вкладок Claude в iTerm. «Разбудить» всегда открывает новую вкладку,
// а старая (claude завершился или вкладку восстановил iTerm после перезагрузки) так и
// висит с пустой оболочкой — у клиентов их копились десятки. Вкладка закрывается, только если:
//   1) на её tty нет процессов, кроме login и самой оболочки (проверка по ps, не по экрану);
//   2) на экране есть след Claude (команда claude --resume, «Resume this session with»
//      или футер его интерфейса), а после следа — только приглашение оболочки и служебные
//      строки (Last login, Restored session…). Набирал что-то после Claude — не трогаем;
//   3) так выглядит на двух проверках подряд с разницей 5 мин — чтобы не закрыть вкладку,
//      на которой человек только что вышел из Claude и ещё читает экран.
// Не опрос: проверка запускается по событиям, после которых и появляются мёртвые вкладки, —
// старт дашборда (после ребута iTerm восстанавливает вкладки), «Разбудить», смерть сессии
// (DIED в death log). Плюс страховка раз в час (например, человек сам набрал /exit).
// Если проверка нашла кандидатов, она сама назначает повторную через 5 мин.
// Ручные вкладки без следа Claude не трогаются никогда. Переписка к этому моменту уже
// выгружена в _история_сессии/, так что со скроллбеком ничего не теряется.
// Выключить: ~/.cc-dashboard/no-tab-reaper.flag
const TAB_REAPER_OFF_FLAG = join(homedir(), ".cc-dashboard", "no-tab-reaper.flag");
const CLAUDE_TRACE = /claude --resume [0-9a-f-]{8,}|Resume this session with|⏵⏵|\? for shortcuts|Claude Code v\d|bypass permissions on|accept edits on/;
const SHELL_TAIL_OK = /^(Last login|Restored session|Saving session|\.\.\.|\[Process completed\]|Session Contents Restored)|[$%#>❯]\s*$|^➜/;
const SHELLS = new Set(["login", "bash", "-bash", "zsh", "-zsh", "sh", "-sh", "fish", "-fish"]);
const LIST_ITERM_TABS = `set RS to ASCII character 30
set US to ASCII character 31
set out to ""
tell application "iTerm"
  repeat with w in windows
    repeat with t in tabs of w
      repeat with s in sessions of t
        try
          set c to contents of s
          set lns to paragraphs of c
          set tailTxt to ""
          set k to 0
          repeat with i from (count of lns) to 1 by -1
            set tailTxt to (item i of lns) & US & tailTxt
            set k to k + 1
            if k ≥ 80 then exit repeat
          end repeat
          set out to out & (unique id of s) & US & (tty of s) & US & tailTxt & RS
        end try
      end repeat
    end repeat
  end repeat
end tell
return out`;
// exit в оболочку + close одной сессии iTerm. Сессия ищется дважды: после exit iTerm
// сам закрывает вкладку, и ссылка из repeat («сессия 1 вкладки N») начинает указывать на
// соседнюю вкладку — close по ней закрывал чужую. Второй поиск — по unique id.
function itermExitAndCloseScript(match: string): string {
  return `tell application "iTerm"
  set target to ""
  repeat with w in windows
    repeat with t in tabs of w
      repeat with s in sessions of t
        try
          if ${match} then
            set target to unique id of s
            tell s to write text "exit"
            exit repeat
          end if
        end try
      end repeat
      if target is not "" then exit repeat
    end repeat
    if target is not "" then exit repeat
  end repeat
  if target is "" then return "not-found"
  delay 0.4
  repeat with w in windows
    repeat with t in tabs of w
      repeat with s in sessions of t
        if (unique id of s) is target then
          tell s to close
          return "ok"
        end if
      end repeat
    end repeat
  end repeat
  return "ok"
end tell`;
}
const deadTabSeen = new Set<string>();
let tabReaperRunning = false;
async function reapDeadClaudeTabs() {
  if (tabReaperRunning || preferredTerm() !== "iTerm2" || existsSync(TAB_REAPER_OFF_FLAG)) return;
  tabReaperRunning = true;
  try {
    const busy = new Set<string>();
    for (const line of (await osaRun(["ps", "-A", "-o", "tty=,comm="], 5000)).split("\n")) {
      const m = line.trim().match(/^(\S+)\s+(.+)$/);
      if (!m || m[1] === "??") continue;
      const comm = m[2].trim().split("/").pop()!;
      if (!SHELLS.has(comm)) busy.add(m[1]);
    }
    const dead = new Map<string, string>();
    for (const rec of (await osaRun(["osascript", "-e", LIST_ITERM_TABS], 20000)).split("\x1e")) {
      const [uid, ttyPath, ...lines] = rec.split("\x1f").map(s => s.trim());
      if (!uid || !ttyPath) continue;
      const tty = ttyPath.replace("/dev/", "");
      if (busy.has(tty)) continue;
      const nonEmpty = lines.map(l => l.trim()).filter(Boolean);
      let last = -1;
      nonEmpty.forEach((l, i) => { if (CLAUDE_TRACE.test(l)) last = i; });
      if (last < 0) continue;
      if (!nonEmpty.slice(last + 1).every(l => SHELL_TAIL_OK.test(l))) continue;
      dead.set(uid, tty);
    }
    for (const uid of [...deadTabSeen]) if (!dead.has(uid)) deadTabSeen.delete(uid);
    let marked = 0;
    for (const [uid, tty] of dead) {
      if (!deadTabSeen.has(uid)) { deadTabSeen.add(uid); marked++; continue; }
      const res = await osaRun(["osascript", "-e", itermExitAndCloseScript(`(unique id of s) is "${uid.replace(/[^A-Za-z0-9-]/g, "")}"`)]);
      deadTabSeen.delete(uid);
      console.log(`[tab-reaper] закрыта мёртвая вкладка Claude ${tty} (${res || "уже закрылась"})`);
    }
    if (marked) requestTabReap(5 * 60 * 1000);
  } catch (e) {
    console.error("[tab-reaper]", e);
  } finally { tabReaperRunning = false; }
}
// Одна отложенная проверка за раз: повторный запрос, пока есть ожидающая, ничего не делает.
let tabReapTimer: ReturnType<typeof setTimeout> | null = null;
function requestTabReap(delayMs: number) {
  if (tabReapTimer) return;
  tabReapTimer = setTimeout(() => { tabReapTimer = null; reapDeadClaudeTabs(); }, delayMs);
}
requestTabReap(3 * 60 * 1000);
setInterval(() => requestTabReap(0), 60 * 60 * 1000);

// Кэш pid по имени приложения (для CGEventPostToPid после успешного select).
const termPidByApp = new Map<TerminalApp, { pid: number; at: number }>();
async function getPidForApp(app: TerminalApp): Promise<number | null> {
  const cached = termPidByApp.get(app);
  if (cached && Date.now() - cached.at < 60000) return cached.pid;
  const pid = parseInt((await osaRun(["pgrep", "-x", app], 5000)).split("\n")[0], 10);
  if (Number.isInteger(pid) && pid > 0) {
    termPidByApp.set(app, { pid, at: Date.now() });
    return pid;
  }
  return null;
}

// Выбирает tab в правильном терминале и возвращает { ok, app, pid, error } —
// pid нужен вызывающему коду чтобы отправить CGEvent именно в этот процесс.
async function selectTabForCGEvent(tty: string): Promise<{ ok: boolean; app?: TerminalApp; pid?: number; error?: string; race?: boolean }> {
  const first = preferredTerm();
  let out = await osaRun(["osascript", "-e", UNIFIED_SELECT_TAB_SCRIPT, "--", tty, first]);
  if (out.startsWith("race:")) {
    await new Promise(r => setTimeout(r, 300));
    out = await osaRun(["osascript", "-e", UNIFIED_SELECT_TAB_SCRIPT, "--", tty, first]);
  }
  if (out.startsWith("race:")) return { ok: false, race: true, error: "race: параллельная отправка в другую вкладку" };
  if (out === "tty not found") return { ok: false, error: "tab not found" };
  if (!out.startsWith("ok:")) return { ok: false, error: "unexpected: " + out };
  const app = out.slice(3) as TerminalApp;
  const pid = await getPidForApp(app);
  if (!pid) return { ok: false, error: app + " not running" };
  return { ok: true, app, pid };
}

// Отправка произвольного текста в TUI. Для iTerm — через AppleScript write text
// (не требует фокуса, окно не прыгает, нет race в verify-loop). Для Terminal.app —
// через CGEventKeyboardSetUnicodeString (там AppleScript-write text для клавиш bang/! не работает).
async function sendTextToTui(tty: string, text: string): Promise<{ ok: boolean; error?: string }> {
  if (!text) return { ok: false, error: "empty text" };
  // Попытка 1: iTerm через write text (без фокуса, без race)
  if (await sendKeysToItermByTty(tty, text)) {
    console.log(`[type-text ${tty}] len=${text.length} via write-text (iTerm) OK`);
    return { ok: true };
  }
  // Попытка 2: Terminal.app через CGEvent (как раньше)
  const sel = await selectTabForCGEvent(tty);
  if (!sel.ok) return { ok: false, error: sel.error };
  if (!loadCG()) return { ok: false, error: "CG FFI failed" };
  cgSendText(sel.pid!, text);
  console.log(`[type-text ${tty}] len=${text.length} CG-direct OK pid=${sel.pid} app=${sel.app}`);
  return { ok: true };
}

// Отправка raw-последовательности символов в iTerm-session по tty через AppleScript
// `write text ... newline no`. Работает БЕЗ активации окна (в отличие от
// CGEventPostToPid, которое молча теряется если iTerm не в фронте).
// sequence — сырая строка со всеми escape-кодами (например Down = ESC+[+B).
// Возвращает true если tty найден в iTerm и write text отработал.
async function sendKeysToItermByTty(tty: string, sequence: string): Promise<boolean> {
  const script = `on run argv
  set targetTty to "/dev/" & (item 1 of argv)
  set seq to item 2 of argv
  try
    tell application "iTerm"
      if it is running then
        repeat with w in windows
          try
            repeat with t in tabs of w
              try
                repeat with s in sessions of t
                  try
                    if (tty of s) is targetTty then
                      tell s to write text seq newline no
                      return "ok"
                    end if
                  end try
                end repeat
              end try
            end repeat
          end try
        end repeat
      end if
    end tell
  end try
  return "not-found"
end run`;
  return (await osaRun(["osascript", "-e", script, "--", tty, sequence])) === "ok";
}

// Escape-последовательности для клавиш при отправке через write text
// (iTerm/Terminal шлют их как стрелки/Enter/Escape в TUI-приложение).
const KEY_SEQ: Record<string, string> = {
  left:   "\x1b[D",
  right:  "\x1b[C",
  up:     "\x1b[A",
  down:   "\x1b[B",
  enter:  "\r",
  escape: "\x1b",
};

// Универсальная отправка raw-клавиш в TUI-вкладку.
// Для iTerm — через AppleScript write text (не требует фокуса, окно не прыгает).
// Для Terminal.app — через CGEventPostToPid (там write text для клавиш не работает).
async function sendRawKey(tty: string, key: "left" | "right" | "up" | "down" | "enter" | "escape"): Promise<{ ok: boolean; error?: string }> {
  const seq = KEY_SEQ[key];
  if (!seq) return { ok: false, error: "invalid key" };
  // Попытка 1: iTerm через write text (без фокуса)
  if (await sendKeysToItermByTty(tty, seq)) {
    console.log(`[send-raw-key ${tty}] key=${key} via write-text (iTerm) OK`);
    return { ok: true };
  }
  // Попытка 2: Terminal.app через CGEvent
  const keyMap: Record<string, number> = {
    left: 123, right: 124, down: 125, up: 126, enter: 36, escape: 53,
  };
  const keyCode = keyMap[key];
  const sel = await selectTabForCGEvent(tty);
  if (!sel.ok) return { ok: false, error: sel.error };
  if (!loadCG()) return { ok: false, error: "CG FFI failed" };
  cgSendKey(sel.pid!, keyCode);
  console.log(`[send-raw-key ${tty}] key=${key} (code=${keyCode}) CG-direct OK pid=${sel.pid} app=${sel.app}`);
  return { ok: true };
}

// Содержимое строки ввода TUI (после маркера ❯), или null если строки ввода на
// экране нет — так бывает, пока Claude отвечает, и это нормальный признак того,
// что отправка прошла.
// Нужно потому, что Claude Code периодически показывает поверх промпта оверлеи
// (например опрос «How is Claude doing this session?»), которые забирают Enter
// себе: текст вставился, а submit не произошёл — ровно симптом «из дашборда
// отправил, в iTerm попало, но висит».
// Читаем напрямую через osascript, без кэша readAllTerminalContents — после
// отправки нужно свежее состояние, а не то, что было до неё.
async function promptLine(tty: string): Promise<string | null> {
  const script = `tell application "iTerm"
  repeat with w in windows
    repeat with t in tabs of w
      repeat with s in sessions of t
        try
          if (tty of s) is "${tty}" then return contents of s
        end try
      end repeat
    end repeat
  end repeat
end tell
return ""`;
  try {
    const proc = Bun.spawn(["osascript", "-e", script], { stdout: "pipe", stderr: "pipe" });
    const out = await new Response(proc.stdout).text();
    await proc.exited;
    const lines = out.split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      const idx = lines[i].indexOf("\u276f");
      if (idx < 0) continue;
      // \u00a0 (nbsp) TUI ставит сразу после маркера — нормализуем, иначе текст
      // «пустого» промпта выглядит непустым.
      return lines[i].slice(idx + 1).replace(/\u00a0/g, " ").trim();
    }
    return null;
  } catch {
    return null;
  }
}

// Убеждаемся, что отправленный текст действительно ушёл, а не висит в строке ввода.
// Дожимаем Enter только если в промпте висит ИМЕННО наш текст: в строке ввода может
// лежать черновик пользователя или вставка из другого источника, и отправлять чужое
// за него нельзя. До attempts попыток, с записью в out.log — чтобы факт дожима был
// виден, а не выводился из симптомов.
async function ensureSubmitted(tty: string, sent: string, attempts = 2): Promise<"sent" | "stuck" | "foreign" | "unknown"> {
  const norm = (v: string) => v.replace(/\s+/g, " ").trim();
  const probe = norm(sent).slice(0, 30);
  if (!probe) return "unknown";
  for (let i = 0; i < attempts; i++) {
    await new Promise(r => setTimeout(r, 700));
    const line = await promptLine(tty);
    if (line === null) return "sent";       // строки ввода нет — Claude уже работает
    const cur = norm(line);
    if (cur.length === 0) return "sent";    // промпт пуст — текст ушёл
    if (!cur.startsWith(probe.slice(0, Math.min(probe.length, cur.length)))) {
      console.log(`[ensure-submit ${tty}] в строке ввода чужой текст — не дожимаю: "${cur.slice(0, 60)}"`);
      return "foreign";
    }
    console.log(`[ensure-submit ${tty}] наш текст висит в строке ввода — дожимаю Enter (попытка ${i + 1})`);
    await sendRawKey(tty, "enter");
  }
  const line = await promptLine(tty);
  const stuck = line !== null && norm(line).length > 0;
  if (stuck) console.log(`[ensure-submit ${tty}] текст всё ещё висит после ${attempts} попыток`);
  return stuck ? "stuck" : "sent";
}

async function answerTuiQuestion(tty: string, optionIndex: number, freeText?: string): Promise<{ ok: boolean; error?: string }> {
  if (optionIndex < 1 || optionIndex > 9) return { ok: false, error: "optionIndex out of range 1-9" };
  tuiContentsCache.byTty.delete(tty);
  tuiContentsCache.at = 0;
  const curModal = await getTuiQuestion(tty);
  const curSelected = curModal?.selectedIdx ?? 1;
  const mKind = curModal?.modalKind;
  const autoSubmitKimi = !!curModal?.kimiAutoSubmit;
  const delta = optionIndex - curSelected;
  const moveSeq = delta >= 0 ? KEY_SEQ.down.repeat(delta) : KEY_SEQ.up.repeat(-delta);

  // В Kimi QuestionDialog (Other) и ApprovalPanel (Reject with feedback) сначала Enter открывает поле ввода,
  // в Codex request_user_input — Tab открывает поле notes, затем печатается freeText + Enter.
  const needsEnterBeforeFreeText = !!freeText && (mKind === "kimi-question" || mKind === "kimi-approval");
  const needsTabBeforeFreeText = !!freeText && mKind === "codex-question";

  // Попытка 1: iTerm через write text
  const firstSeq = needsEnterBeforeFreeText
    ? (moveSeq + KEY_SEQ.enter)
    : needsTabBeforeFreeText
      ? (moveSeq + "\t")
      : (moveSeq + (freeText || "") + KEY_SEQ.enter);
  if (await sendKeysToItermByTty(tty, firstSeq)) {
    if ((needsEnterBeforeFreeText || needsTabBeforeFreeText) && freeText) {
      await new Promise(r => setTimeout(r, 150));
      await sendKeysToItermByTty(tty, freeText + KEY_SEQ.enter);
    }
    if (mKind === "kimi-question" && autoSubmitKimi) {
      await new Promise(r => setTimeout(r, 180));
      await sendKeysToItermByTty(tty, KEY_SEQ.enter);
    }
    tuiContentsCache.byTty.delete(tty);
    tuiContentsCache.at = 0;
    console.log(`[answer-question ${tty} kind=${mKind ?? "std"} idx=${optionIndex} from=${curSelected} autoSubmit=${autoSubmitKimi} freeText=${freeText ? "yes(" + freeText.length + ")" : "no"}] write-text (iTerm) OK`);
    return { ok: true };
  }
  // Попытка 2: Terminal.app через CGEvent (как раньше)
  const sel = await selectTabForCGEvent(tty);
  if (!sel.ok) return { ok: false, error: sel.error };
  const termPid = sel.pid!;
  if (!loadCG()) return { ok: false, error: "CGEvent FFI failed to load" };
  try {
    const stepKey = delta >= 0 ? 125 : 126; // 125=Down, 126=Up
    const steps = Math.abs(delta);
    for (let i = 0; i < steps; i++) {
      cgSendKey(termPid, stepKey);
      await new Promise(r => setTimeout(r, 60));
    }
    await new Promise(r => setTimeout(r, 150));
    if (!freeText || freeText.length === 0) {
      cgSendKey(termPid, 36);  // Enter
    } else if (needsEnterBeforeFreeText || needsTabBeforeFreeText) {
      cgSendKey(termPid, needsTabBeforeFreeText ? 48 : 36);  // 48=Tab, 36=Enter
      await new Promise(r => setTimeout(r, 150));
      cgSendText(termPid, freeText);
      await new Promise(r => setTimeout(r, 200));
      cgSendKey(termPid, 36);  // Enter to save/submit
    } else {
      cgSendText(termPid, freeText);
      await new Promise(r => setTimeout(r, 200));
      cgSendKey(termPid, 36);  // Enter to submit
    }
    if (mKind === "kimi-question" && autoSubmitKimi) {
      await new Promise(r => setTimeout(r, 180));
      cgSendKey(termPid, 36);  // Confirm Submit tab
    }
    tuiContentsCache.byTty.delete(tty);
    tuiContentsCache.at = 0;
    console.log(`[answer-question ${tty} kind=${mKind ?? "std"} idx=${optionIndex} from=${curSelected} autoSubmit=${autoSubmitKimi} freeText=${freeText ? "yes(" + freeText.length + ")" : "no"}] CG-direct OK pid=${termPid}`);
    return { ok: true };
  } catch (e: any) {
    console.error("[answer-question] CG error:", e?.message || e);
    return { ok: false, error: "CG inject failed: " + (e?.message || String(e)) };
  }
}

async function controlTerminal(tty: string, action: "focus" | "send", msg = ""): Promise<{ result: string; stderr: string }> {
  const proc = Bun.spawn(["osascript", "-e", APPLESCRIPT_BODY, "--", tty, action, msg], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  await proc.exited;
  const result = out.trim();
  const stderr = err.trim();
  const ts = new Date().toLocaleTimeString("ru-RU");
  console.log(`[${ts}] [osascript ${action} ${tty}] result="${result}" stderr="${stderr}"`);
  return { result, stderr };
}

const MANIFEST_JSON = JSON.stringify({
  name: "CC Dashboard",
  short_name: "CC Dashboard",
  start_url: "/",
  scope: "/",
  display: "standalone",
  orientation: "any",
  background_color: "#0d1117",
  theme_color: "#0d1117",
  icons: [
    { src: "/icon.svg?v=2", sizes: "any", type: "image/svg+xml", purpose: "any" },
    { src: "/icon-192.png?v=2", sizes: "192x192", type: "image/png", purpose: "any" },
    { src: "/icon-512.png?v=2", sizes: "512x512", type: "image/png", purpose: "any" },
  ],
});

const ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
  <defs>
    <style>@font-face{font-family:'UC';font-weight:700;src:url(data:font/woff2;base64,d09GMgABAAAAAAO8ABEAAAAACJgAAANkB9sAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGhQbEBwaBmAANAgECYVmEQgKdIEGATYCJAMICwYABCAFhQwHIAwHG34HSC4KbGPa4EV4sEaPSK++ljHLisJwCDEEUY7lXpIHKhCPJ0BF4IEkqgpHrkL3dTWQQ1Kdqj/aJjOva7uGSWPRPT8icvy494Mz7z7i3CC/G4SEZIXmdFu6oSmCfQt98RPJ7jZKJKRAQklCimL9vqr66PrD/Wz6trZ9HFbgQCqI5qOMujuqtGiC407g4wOhUz9F3eaIaEOKXjyDAG4AQFwMnBMYPxdDV4aZa8x0TI9q+uRaaP2n7jUWyGMNpxK7smml0QACJGQ1YK27RrHrGY2wLn8ZRUq0j40ETYhBN0K0kCbSJgEMSLIi0aH8Q35rFupBzhLsrepKZJdEfEeonDfY0SOtMYLkAOQN5LKMxggqR5AsjBF0DuSzTs2vVnaC9YT1uu71hHzo7+hmk9rUjX6rZ70vDpiOPQBM50YupfBsVg9RcoxgUBjjXe+TIRiEYAZ15iWuGMGSUwKs0ypVleK1ynBtzbXfQYQ89rb2srcyGoliBCutrpmaHwjhBpvPmmWcdpC1xllLTZG+uzmQtSOvuXL0ejIlRwleq1bAlfoFO4d1ap7IWuV4fs2O4cprR/8mCkfKjREcOSU1Ki9XkJC24bx3ERe4MS7Fe1Ay+8nuL0UABKID/mqQEA7+lKaB+MIfAAWA6UzGw8iDDQMvUGHWxZ/us43av7vOt6i/O/0/XKybrRv+Yq3Xnv31koCMifYZp2koKuq2YLOlejGzMOii1+t4xNZadX30G3DpnPrVbUkdR9/HDg+aP0++8+83V/kKAAK2W5y+yHGbd+G/xd0OwOnSHgBPKckJ8Wamzugj2FEACPwCXtv7AmK+j9A0yK1qki8LhlzN4oAifnMLCNEHPIqNfi3EOEAWNJjPFGJqgamwyzZT0157a80ypoW0evpJK2ntpkIoUkvYTJYMIKhIQCIQCYCDA3A+RGXFgqCUS2VUW8Z674supUsUdBqwEwoS7hvEp3N/BWzGXMSVySUstnDgdJwhFyKQGw+67LjzwZ9NZ9J5kLOddLLYUgrbuwNGo4QkNMZFl3lsKl0gJW/lAhoeyVh6wNyjC3AXLZ8HX3+BAOP46UTKXtYAIq5a8vUnV0IeDa1vOpKL6a8O3GnA8gmNi0ZFLBn7iRuLROapBEtYqnPLQXtYwp23yPV/ZJzNDgA=) format('woff2');}</style>
  </defs>
  <rect width="512" height="512" rx="96" fill="#000000"/>
  <rect x="32" y="32" width="448" height="448" rx="72" fill="none" stroke="#ffffff" stroke-width="6" opacity="0.85"/>
  <text x="256" y="256" font-family="UC" font-weight="700" font-size="340" fill="#ffffff" text-anchor="middle" dominant-baseline="central">CC</text>
</svg>`;

const CACHE_VERSION = "cc-dashboard-v149";
const SERVICE_WORKER_JS = `
const CACHE = "${CACHE_VERSION}";
self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(["/"])).catch(() => {}));
  self.skipWaiting();
});
self.addEventListener('activate', e => e.waitUntil((async () => {
  const keys = await caches.keys();
  await Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)));
  await self.clients.claim();
})()));
self.addEventListener('fetch', e => {
  // Network-first для главной HTML страницы. Если сервер недоступен — отдаём кэш с offline-баннером.
  const url = new URL(e.request.url);
  if (e.request.method !== "GET") return;
  if (url.pathname === "/" || url.pathname === "/login") {
    e.respondWith((async () => {
      try {
        const fresh = await fetch(e.request);
        const cache = await caches.open(CACHE);
        cache.put("/", fresh.clone()).catch(() => {});
        return fresh;
      } catch (err) {
        const cached = await caches.match("/");
        if (cached) return cached;
        return new Response("<h1>Нет связи с дашбордом</h1><p>Не удалось загрузить страницу. Проверь интернет.</p>", { status: 503, headers: { "content-type": "text/html; charset=utf-8" } });
      }
    })());
  }
});
self.addEventListener('push', e => {
  let data = { title: 'CC Dashboard', body: '', tag: undefined };
  try { if (e.data) data = Object.assign(data, e.data.json()); } catch {}
  e.waitUntil(self.registration.showNotification(data.title, {
    body: data.body,
    tag: data.tag,
    icon: '/icon-192.png?v=2',
    badge: '/icon-192.png?v=2',
    data: { url: '/' },
  }));
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  e.waitUntil((async () => {
    const list = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of list) {
      if (c.url.includes(self.registration.scope) && 'focus' in c) return c.focus();
    }
    if (self.clients.openWindow) return self.clients.openWindow('/');
  })());
});
`;

const HTML = `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
<meta name="theme-color" content="#0d1117" />
<meta name="apple-mobile-web-app-capable" content="yes" />
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />
<meta name="apple-mobile-web-app-title" content="CC Dashboard" />
<link rel="manifest" href="/manifest.json" />
<link rel="icon" type="image/svg+xml" href="/icon.svg?v=2" />
<link rel="icon" type="image/png" sizes="192x192" href="/icon-192.png?v=2" />
<link rel="icon" type="image/png" sizes="512x512" href="/icon-512.png?v=2" />
<link rel="apple-touch-icon" sizes="180x180" href="/icon-180.png?v=2" />
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=UnifrakturCook:wght@700&family=Pirata+One&display=swap" rel="stylesheet">
<title> </title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  /* html background = такой же как у body. Иначе на iOS PWA под home indicator area
     (safe-area-inset-bottom) может просвечивать дефолтный белый html-фон — как
     светлая полоса снизу экрана, видимая во всех view (не только composer). */
  html { background: #0d1117; }
  body { font: 14px/1.4 -apple-system, "SF Pro Text", system-ui, sans-serif; background: #0d1117; color: #c9d1d9; margin: 0; padding: 16px; height: 100vh; max-height: 100vh; overflow: hidden; display: flex; flex-direction: column; }
  /* Chrome fullscreen on macOS slides a toolbar over the top ~60px when cursor hits the top edge.
     Detection via JS: body.chrome-fs is set when window covers the whole screen.
     В фуллскрине прижимаем body к 100vh с overflow:hidden, чтобы выезжающий тулбар Chrome
     не показывал «дырку» под собой и не было лишнего скроллбара. Скролл живёт внутри .feed. */
  body.chrome-fs { padding-top: 64px; height: 100vh; max-height: 100vh; overflow: hidden; }
  .topbar { display: flex; align-items: center; gap: 10px; margin-bottom: 8px; padding: 4px 0; }
  h1 { font-family: 'UnifrakturCook', 'Pirata One', serif; font-size: clamp(26px, 4.5vw, 42px); font-weight: 700; margin: 0; flex: 1; min-width: 0; color: #f0f6fc; text-align: center; letter-spacing: 0.04em; line-height: 1.05; text-shadow: 0 0 14px rgba(255,255,255,0.1), 0 2px 6px rgba(0,0,0,0.5); }
  h1 .logo-text { position: relative; cursor: pointer; user-select: none; display: inline-block; transition: text-shadow 0.15s; }
  h1 .logo-text:hover { text-shadow: 0 0 20px rgba(255,255,255,0.18), 0 2px 6px rgba(0,0,0,0.5); }
  h1 .blood { position: absolute; left: 0; right: 0; top: 0; color: #a30000; pointer-events: none; text-shadow: 0 0 10px rgba(180,0,0,0.55), 0 2px 6px rgba(60,0,0,0.7); clip-path: inset(0 0 100% 0); animation: bloodDrip 90s linear infinite; animation-delay: -80s; will-change: clip-path, opacity; }
  @keyframes bloodDrip {
    0%, 94% { clip-path: inset(0 0 100% 0); opacity: 0.92; }
    97% { clip-path: inset(0 0 50% 0); opacity: 0.92; }
    98.5% { clip-path: inset(0 0 0 0); opacity: 0.92; }
    99.5% { clip-path: inset(0 0 0 0); opacity: 0.8; }
    100% { clip-path: inset(0 0 0 0); opacity: 0; }
  }
  .menu-btn { background: #21262d; border: 0; color: #ffffff; border-radius: 50%; padding: 0; cursor: pointer; align-items: center; justify-content: center; width: 40px; height: 40px; min-width: 40px; display: inline-flex; flex-shrink: 0; transition: background 0.15s; }
  .menu-btn:hover { background: #30363d; }
  .menu-btn svg { width: 18px; height: 18px; display: block; }
  /* .topbar-spacer удалён в v1.0.91 — раньше был заглушкой справа для симметрии с бургером,
     теперь эту роль выполняет кнопка смены темы (#topbar-theme-btn, тоже 40px). */
  /* Update overlay — полноэкранный фон в цвет темы, минимализм: заголовок + полоса + проценты */
  #upd-overlay { position: fixed; inset: 0; background: #0d1117; z-index: 9999; display: flex; align-items: center; justify-content: center; }
  body.theme-light #upd-overlay { background: #f6f8fa; }
  .upd-content { text-align: center; }
  .upd-title { font-family: 'UnifrakturCook', 'Pirata One', serif; font-size: clamp(28px, 5vw, 40px); font-weight: 700; color: #f0f6fc; letter-spacing: 0.04em; margin: 0 0 28px; text-shadow: 0 0 10px rgba(255,255,255,0.08); }
  body.theme-light .upd-title { color: #0d1117; text-shadow: none; }
  .upd-bar-bg { width: clamp(220px, 60vw, 320px); height: 4px; background: #30363d; border-radius: 2px; overflow: hidden; margin: 0 auto; }
  body.theme-light .upd-bar-bg { background: #d0d7de; }
  .upd-bar { height: 100%; width: 0%; background: #58a6ff; transition: width 0.5s ease; }
  body.theme-light .upd-bar { background: #0969da; }
  .upd-percent { font-size: 13px; margin-top: 14px; color: #8b949e; font-variant-numeric: tabular-nums; letter-spacing: 0.05em; }
  body.theme-light .upd-percent { color: #57606a; }
  .conn-modal { position: fixed; inset: 0; background: rgba(0,0,0,0.7); backdrop-filter: blur(4px); z-index: 250; display: flex; align-items: center; justify-content: center; padding: 24px; }
  .conn-modal-inner { background: #0d1117; border: 1.5px solid #f85149; border-radius: 16px; padding: 36px 32px 28px; max-width: 460px; width: 100%; display: flex; flex-direction: column; align-items: center; gap: 14px; text-align: center; box-shadow: 0 16px 48px rgba(248,81,73,0.18), 0 0 60px rgba(248,81,73,0.12); }
  .conn-modal.warn .conn-modal-inner { border-color: #d4a500; box-shadow: 0 16px 48px rgba(212,165,0,0.18), 0 0 60px rgba(212,165,0,0.12); }
  .conn-icon { width: 56px; height: 56px; display: flex; align-items: center; justify-content: center; color: #f85149; }
  .conn-modal.warn .conn-icon { color: #d4a500; }
  .conn-icon svg { width: 100%; height: 100%; }
  .conn-title { font-family: 'UnifrakturCook', 'Pirata One', serif; font-size: clamp(28px, 6vw, 38px); font-weight: 700; margin: 0; color: #f0f6fc; letter-spacing: 0.03em; line-height: 1.1; text-shadow: 0 0 14px rgba(255,255,255,0.08), 0 2px 6px rgba(0,0,0,0.5); }
  .conn-detail { color: #8b949e; font-size: 14px; line-height: 1.5; margin: 0; }
  .conn-retry { margin-top: 10px; background: #21262d; border: 0; color: #fff; padding: 10px 24px; border-radius: 22px; font-family: inherit; font-size: 14px; cursor: pointer; transition: background 0.15s, transform 0.15s; }
  .conn-retry:hover { background: #30363d; }
  .conn-retry:active { transform: scale(0.97); }
  body.theme-light .conn-modal-inner { background: #ffffff; }
  body.theme-light .conn-title { color: #0d1117; text-shadow: 0 0 8px rgba(0,0,0,0.05); }
  body.theme-light .conn-detail { color: #57606a; }
  body.theme-light .conn-retry { background: #eaeef2; color: #1f2328; }
  body.theme-light .conn-retry:hover { background: #d0d7de; }
  .update-btn { background: #1f6feb !important; position: relative; }
  .update-btn:hover { background: #2c7bef !important; }
  .update-btn::after { content: ""; position: absolute; top: 4px; right: 4px; width: 8px; height: 8px; background: #f0c674; border-radius: 50%; }
  .update-modal { position: fixed; inset: 0; background: rgba(0,0,0,0.6); z-index: 200; display: flex; align-items: center; justify-content: center; padding: 20px; }
  .update-modal-inner { background: #161b22; border: 1px solid #30363d; border-radius: 14px; padding: 24px; max-width: 480px; width: 100%; max-height: 80vh; overflow-y: auto; }
  .update-modal h2 { font-size: 18px; margin: 0 0 6px; color: #e6edf3; }
  .update-versions { color: #8b949e; font-size: 13px; margin-bottom: 14px; }
  .update-versions span { color: #58a6ff; font-weight: 500; }
  .update-versions .upd-date { color: #6e7681; }
  .update-notes-title { font-size: 13px; color: #8b949e; margin-bottom: 6px; }
  .update-notes { margin: 0 0 18px; padding-left: 20px; color: #c9d1d9; font-size: 14px; line-height: 1.5; }
  .update-notes li { margin-bottom: 4px; }
  .update-notes .upd-version-block { list-style: none; margin-bottom: 14px; }
  .update-notes .upd-version-block strong { color: #58a6ff; font-size: 13px; font-weight: 600; }
  body.theme-light .update-notes .upd-version-block strong { color: #0969da; }
  .update-notes .upd-version-block .upd-date { color: #6e7681; font-size: 11px; margin-left: 4px; }
  .update-notes .upd-sub-notes { margin: 4px 0 0 0; padding-left: 18px; }
  .update-notes .upd-sub-notes li { font-size: 13px; margin-bottom: 3px; }
  .update-actions { display: flex; gap: 10px; justify-content: flex-end; }
  .update-actions button { padding: 9px 16px; border-radius: 8px; border: 0; font-size: 14px; cursor: pointer; }
  .upd-cancel { background: #21262d; color: #c9d1d9; }
  .upd-cancel:hover { background: #30363d; }
  .upd-apply { background: #238636; color: #fff; }
  .upd-apply:hover { background: #2ea043; }
  .upd-apply:disabled { opacity: 0.6; cursor: not-allowed; }
  /* New session modal — стиль логин-формы */
  .ns-modal-inner { background: #161b22; border: 1px solid #30363d; border-radius: 14px; padding: 28px 26px 22px; max-width: 420px; width: 100%; display: flex; flex-direction: column; gap: 14px; box-shadow: 0 16px 48px rgba(0,0,0,0.5); }
  .ns-title { font-family: 'UnifrakturCook', 'Pirata One', serif; font-size: clamp(32px, 6vw, 42px); font-weight: 700; margin: 0 0 8px; text-align: center; color: #f0f6fc; letter-spacing: 0.04em; text-shadow: 0 0 12px rgba(255,255,255,0.1), 0 2px 6px rgba(0,0,0,0.5); }
  .ns-input { background: #0d1117; border: 1px solid #30363d; color: #e6edf3; border-radius: 22px; padding: 12px 20px; font-size: 15px; font-family: inherit; width: 100%; box-sizing: border-box; }
  .ns-input:focus { outline: 0; border-color: #58a6ff; }
  .ns-input::placeholder { color: #6e7681; }
  .ns-input-with-action { position: relative; display: flex; align-items: center; }
  .ns-input-with-action .ns-input { padding-right: 48px; }
  .ns-folder-btn { position: absolute; right: 8px; top: 50%; transform: translateY(-50%); background: transparent; border: 0; color: #8b949e; cursor: pointer; width: 32px; height: 32px; display: inline-flex; align-items: center; justify-content: center; border-radius: 50%; }
  .ns-folder-btn:hover { background: #21262d; color: #c9d1d9; }
  .ns-folder-btn svg { width: 18px; height: 18px; }
  .ns-folder-list { position: absolute; top: calc(100% + 4px); left: 0; right: 0; background: #0d1117; border: 1px solid #30363d; border-radius: 12px; max-height: 220px; overflow-y: auto; z-index: 20; box-shadow: 0 8px 24px rgba(0,0,0,0.5); }
  .ns-folder-item { padding: 10px 16px; cursor: pointer; font-size: 13px; color: #c9d1d9; font-family: ui-monospace, "SF Mono", monospace; border-bottom: 1px solid #21262d; }
  .ns-folder-item:last-child { border-bottom: 0; }
  .ns-folder-item:hover { background: #21262d; }
  .ns-toggle-row { display: flex; align-items: center; justify-content: space-between; padding: 8px 4px; cursor: pointer; color: #c9d1d9; font-size: 14px; }
  .ns-toggle-row:hover { color: #fff; }
  .ns-error { color: #f85149; font-size: 13px; min-height: 18px; text-align: center; }
  .ns-resume-hint { color: #58a6ff; font-size: 12px; line-height: 1.45; padding: 8px 12px; background: rgba(88,166,255,0.08); border: 1px solid rgba(88,166,255,0.3); border-radius: 8px; text-align: left; }
  .ns-resume-hint.warn { color: #f0c674; background: rgba(240,198,116,0.08); border-color: rgba(240,198,116,0.3); }
  .ns-input.locked, .toggle.locked { opacity: 0.55; pointer-events: none; }
  .ns-actions { display: flex; gap: 10px; }
  .ns-btn { flex: 1; padding: 12px 16px; border-radius: 22px; border: 0; font-size: 14px; font-weight: 500; cursor: pointer; font-family: inherit; transition: background 0.15s, transform 0.15s; }
  .ns-btn:active { transform: scale(0.98); }
  .ns-btn-secondary { background: #21262d; color: #c9d1d9; }
  .ns-btn-secondary:hover { background: #30363d; }
  .ns-btn-primary { background: #238636; color: #fff; }
  .ns-btn-primary:hover { background: #2ea043; }
  .ns-btn:disabled { opacity: 0.55; cursor: not-allowed; }
  /* Light theme overrides */
  body.theme-light .ns-modal-inner { background: #ffffff; border-color: #d0d7de; }
  body.theme-light .ns-title { color: #0d1117; text-shadow: 0 0 8px rgba(0,0,0,0.05); }
  body.theme-light .ns-input { background: #f6f8fa; border-color: #d0d7de; color: #1f2328; }
  body.theme-light .ns-input::placeholder { color: #6e7681; }
  body.theme-light .ns-folder-list { background: #ffffff; border-color: #d0d7de; }
  body.theme-light .ns-folder-item { color: #1f2328; border-bottom-color: #eaeef2; }
  body.theme-light .ns-folder-item:hover { background: #f6f8fa; }
  body.theme-light .ns-toggle-row { color: #1f2328; }
  body.theme-light .ns-btn-secondary { background: #eaeef2; color: #1f2328; }
  body.theme-light .ns-btn-secondary:hover { background: #d0d7de; }
  body.theme-light .ns-btn-primary { background: #1f883d; }
  body.theme-light .ns-btn-primary:hover { background: #2c9c4d; }
  .refresh-btn.spinning svg { animation: spin 0.6s linear infinite; }
  /* Drawer (sessions list) — slides in from left on all platforms */
  #drawer { position: fixed; top: 0; left: 0; bottom: 0; width: min(85vw, 360px); background: #0d1117; border-right: 1px solid #30363d; transform: translateX(-100%); transition: transform 0.22s ease; z-index: 100; display: flex; flex-direction: column; padding-top: env(safe-area-inset-top, 0); padding-bottom: env(safe-area-inset-bottom, 0); overflow-y: auto; overscroll-behavior: contain; }
  #drawer.open { transform: translateX(0); }
  .drawer-head { display: flex; align-items: center; justify-content: space-between; padding: 12px 14px; border-bottom: 1px solid #30363d; position: sticky; top: 0; background: #0d1117; z-index: 1; }
  body.theme-light .drawer-head { background: #ffffff; }
  .drawer-title { font-family: 'UnifrakturCook', 'Pirata One', serif; font-size: 28px; font-weight: 700; color: #f0f6fc; letter-spacing: 0.03em; line-height: 1; text-shadow: 0 0 10px rgba(255,255,255,0.08); }
  .drawer-section { border-bottom: 1px solid #21262d; }
  .drawer-section:last-child { border-bottom: 0; }
  .drawer-section-head { display: flex; align-items: center; justify-content: space-between; padding: 12px 14px; cursor: pointer; user-select: none; color: #e6edf3; font-size: 14px; font-weight: 500; }
  .drawer-section-head:hover { background: #161b22; }
  .drawer-section-head .drawer-chevron { width: 16px; height: 16px; transition: transform 0.2s; color: #8b949e; }
  .drawer-section.open > .drawer-section-head .drawer-chevron { transform: rotate(180deg); }
  .drawer-section-body { display: none; overflow: hidden; }
  .drawer-section.open > .drawer-section-body { display: block; }
  .drawer-section .grid { padding: 4px 12px 12px; }
  .new-session-btn { display: flex; align-items: center; justify-content: center; width: calc(100% - 24px); margin: 8px 12px 4px; padding: 12px; background: transparent; border: 1.5px solid #ffffff; color: #ffffff; border-radius: 8px; cursor: pointer; font-family: 'UnifrakturCook', 'Pirata One', serif; font-size: 20px; font-weight: 700; letter-spacing: 0.04em; text-shadow: 0 0 10px rgba(255,255,255,0.15); line-height: 1.2; transition: background 0.15s, transform 0.15s; }
  .new-session-btn:hover { background: rgba(255,255,255,0.05); transform: scale(1.02); }
  body.theme-light .new-session-btn { border-color: #0d1117; color: #0d1117; text-shadow: 0 0 6px rgba(0,0,0,0.06); }
  body.theme-light .new-session-btn:hover { background: rgba(0,0,0,0.04); }
  .drawer-item { display: flex; align-items: center; justify-content: space-between; padding: 10px 14px 10px 28px; cursor: pointer; color: #c9d1d9; font-size: 14px; }
  .drawer-item:hover { background: #161b22; }
  .drawer-item .drawer-item-state { color: #6e7681; font-size: 12px; }
  .drawer-item.active .drawer-item-state { color: #3fb950; }
  .toggle { position: relative; display: inline-block; width: 46px; height: 26px; background: #30363d; border-radius: 13px; transition: background 0.2s; flex-shrink: 0; pointer-events: none; }
  .toggle .toggle-thumb { position: absolute; top: 3px; left: 3px; width: 20px; height: 20px; background: #f0f6fc; border-radius: 50%; transition: transform 0.22s cubic-bezier(0.4, 0, 0.2, 1); box-shadow: 0 1px 3px rgba(0,0,0,0.4); }
  .toggle.on { background: #238636; }
  .toggle.on .toggle-thumb { transform: translateX(20px); }
  /* Theme toggle — sun on left (light), moon on right (dark) */
  .theme-toggle .toggle-thumb { display: flex; align-items: center; justify-content: center; }
  .theme-toggle .theme-icon { width: 13px; height: 13px; color: #8b949e; }
  .theme-toggle .theme-icon-moon { display: none; }
  .theme-toggle.on .theme-icon-sun { display: none; }
  .theme-toggle.on .theme-icon-moon { display: block; }
  .theme-toggle.on { background: #1f3a8a; }
  /* Раскрывающийся пункт настроек с под-выбором */
  .drawer-sub-head { display: flex; align-items: center; justify-content: space-between; }
  .drawer-sub-state { display: inline-flex; align-items: center; gap: 6px; color: #8b949e; font-size: 13px; }
  .drawer-chevron-sm { width: 14px; height: 14px; transition: transform 0.2s; }
  .drawer-sub.open .drawer-chevron-sm { transform: rotate(180deg); }
  .drawer-sub-body { max-height: 0; overflow: hidden; transition: max-height 0.25s ease; }
  .drawer-sub.open .drawer-sub-body { max-height: 80px; }
  /* 2-position segmented switch */
  .theme-switch { position: relative; display: flex; margin: 4px 28px 12px; background: #21262d; border-radius: 999px; padding: 3px; }
  .theme-switch-thumb { position: absolute; top: 3px; left: 3px; width: calc(50% - 3px); height: calc(100% - 6px); background: #ffffff; border-radius: 999px; transition: transform 0.22s cubic-bezier(0.4, 0, 0.2, 1); box-shadow: 0 1px 4px rgba(0,0,0,0.4); }
  .theme-switch[data-active="light"] .theme-switch-thumb { transform: translateX(calc(100% + 0px)); }
  .theme-switch-opt { flex: 1; background: transparent; border: 0; padding: 8px 12px; color: #c9d1d9; font-size: 13px; cursor: pointer; border-radius: 999px; z-index: 1; transition: color 0.2s; font-family: inherit; }
  .theme-switch[data-active="dark"] .theme-switch-opt[data-theme="dark"],
  .theme-switch[data-active="light"] .theme-switch-opt[data-theme="light"] { color: #0d1117; font-weight: 500; }
  .drawer-section-count { color: #6e7681; font-size: 12px; font-weight: 400; margin-left: 4px; }
  .hidden-list { padding: 4px 14px 12px 14px; }
  .hidden-list-item { display: flex; align-items: center; justify-content: space-between; padding: 6px 0; font-size: 12px; color: #8b949e; border-bottom: 1px solid #21262d; }
  .hidden-list-item:last-child { border-bottom: 0; }
  .hidden-list-item .sid { font-family: ui-monospace, monospace; }
  .hidden-list-item button { background: #21262d; border: 0; color: #58a6ff; font-size: 11px; padding: 4px 8px; border-radius: 4px; cursor: pointer; }
  .hidden-list-item button:hover { background: #30363d; }
  .hidden-list-empty { padding: 12px 0; text-align: center; color: #6e7681; font-size: 12px; }
  .drawer-sub.open > .drawer-sub-body { max-height: 240px; }
  .drawer-dot { display: inline-block; width: 8px; height: 8px; background: #f85149; border-radius: 50%; margin-left: 8px; vertical-align: middle; }
  .green-dot { display: inline-block; width: 8px; height: 8px; background: #3fb950; border-radius: 50%; margin-left: 6px; vertical-align: middle; box-shadow: 0 0 6px rgba(63,185,80,0.5); }
  .menu-btn { position: relative; }
  .menu-dot { position: absolute; top: 5px; right: 5px; width: 8px; height: 8px; background: #f85149; border-radius: 50%; }
  .drawer-close { background: transparent; border: 0; color: #f0f6fc; font-family: 'UnifrakturCook', 'Pirata One', serif; font-weight: 700; font-size: 24px; cursor: pointer; line-height: 1; padding: 0; width: 24px; height: 24px; display: inline-flex; align-items: center; justify-content: center; text-shadow: 0 0 8px rgba(255,255,255,0.1); }
  .drawer-close:hover { color: white; }
  .drawer-backdrop { display: block; position: fixed; inset: 0; background: rgba(0,0,0,0.55); z-index: 99; opacity: 0; pointer-events: none; transition: opacity 0.22s; }
  .drawer-backdrop.open { opacity: 1; pointer-events: auto; }
  /* Cards inside drawer: vertical list */
  .grid { display: flex !important; flex-direction: column; gap: 6px; padding: 12px; margin: 0; overflow-y: auto; flex: 1; }
  .meta { display: none; }
  .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(240px, 1fr)); gap: 8px; flex-shrink: 0; margin-bottom: 16px; }
  .card { background: #161b22; border: 1px solid #30363d; border-left-width: 3px; border-radius: 8px; padding: 12px; cursor: pointer; transition: background 0.1s; }
  .card:hover { background: #1c2128; }
  .card.open { background: #1f2733; border-color: #58a6ff; }
  .card.thinking { border-left-color: #f0c674; }
  .card.tool { border-left-color: #58a6ff; }
  .card.waiting { border-left-color: #3fb950; }
  .card.idle { border-left-color: #6e7681; opacity: 0.65; }
  .card.unknown { border-left-color: #f85149; }
  .title { font-size: 13px; font-weight: 500; color: #e6edf3; line-height: 1.35; margin-bottom: 4px; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
  .cwd { font-size: 11px; color: #8b949e; word-break: break-all; margin-bottom: 8px; }
  .cwd.big { font-size: 13px; color: #c9d1d9; }
  .row { display: flex; justify-content: space-between; align-items: center; font-size: 12px; color: #8b949e; }
  .status { font-weight: 500; }
  .status.thinking { color: #f0c674; }
  .status.tool { color: #58a6ff; }
  .status.waiting { color: #3fb950; }
  .status.idle { color: #6e7681; }
  .status.unknown { color: #f85149; }
  .badge { display: inline-block; font-size: 10px; padding: 1px 5px; border-radius: 3px; background: #30363d; color: #8b949e; margin-left: 6px; vertical-align: middle; }
  .empty { color: #6e7681; padding: 40px; text-align: center; grid-column: 1 / -1; }
  .card.self { border-left-color: #a371f7; background: #1a1228; }
  .card.self::after { content: 'это твой чат'; display: block; font-size: 10px; color: #a371f7; margin-top: 4px; text-transform: uppercase; letter-spacing: 0.05em; }
  .card.dead { opacity: 0.55; }
  .resume-btn { display: inline-block; margin-top: 6px; background: #1f6feb; border: 0; color: white; padding: 4px 10px; border-radius: 5px; font-size: 11px; cursor: pointer; font-weight: 500; }
  .card { position: relative; }
  .hide-btn { position: absolute; top: 4px; right: 6px; background: transparent; border: 0; color: #8b949e; padding: 0; width: 22px; height: 22px; line-height: 1; cursor: pointer; font-family: 'UnifrakturCook', 'Pirata One', serif; font-weight: 700; font-size: 20px; display: inline-flex; align-items: center; justify-content: center; transition: color 0.15s, transform 0.15s; }
  /* Sleep-кнопка (полумесяц) — слева от X, в той же стилистике. */
  .sleep-btn { position: absolute; top: 4px; right: 30px; background: transparent; border: 0; color: #8b949e; padding: 0; width: 22px; height: 22px; cursor: pointer; display: inline-flex; align-items: center; justify-content: center; transition: color 0.15s, transform 0.15s; }
  .sleep-btn svg { width: 14px; height: 14px; display: block; }
  .sleep-btn:hover { color: #58a6ff; transform: scale(1.15); }
  .sleep-btn:disabled { opacity: 0.5; cursor: not-allowed; }
  body.theme-light .sleep-btn { color: #57606a; }
  body.theme-light .sleep-btn:hover { color: #0969da; }
  .main-pin { position: absolute; top: 6px; right: 8px; color: #58a6ff; pointer-events: none; display: inline-flex; }
  .main-pin svg { width: 16px; height: 16px; display: block; }
  .hide-btn:hover { color: #f85149; transform: scale(1.15); }
  body.theme-light .hide-btn { color: #57606a; }
  body.theme-light .hide-btn:hover { color: #cf222e; }
  .resume-btn:hover { background: #388bfd; }
  .resume-btn:disabled { background: #30363d; color: #6e7681; cursor: not-allowed; }

  /* Panels (multi-session workspace) */
  #panels { display: flex; gap: 12px; overflow-x: auto; flex: 1 1 0; min-height: 0; padding-bottom: 12px; }
  #panels:empty { flex: 0 0 0; padding: 0; min-height: 0; }
  #panels:empty::before { content: ''; }
  .welcome { display: none; flex: 1 1 0; min-height: 0; flex-direction: column; padding: 32px 24px 80px; overflow-y: auto; -webkit-overflow-scrolling: touch; overscroll-behavior: contain; }
  .welcome.show { display: flex; }
  .welcome-inner { width: 100%; margin: 0 auto; padding-bottom: env(safe-area-inset-bottom, 0px); flex-shrink: 0; }
  /* align-items: stretch (default для grid) — карточки одного row растягиваются на
     одинаковую высоту. Раньше был align-items: start, из-за чего New Session кнопка
     (без строки статуса) оказывалась ниже обычных карточек с 2 строками. */
  .welcome-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(clamp(240px, 25vw, 320px), 1fr)); gap: 14px; }
  .welcome-grid .card { padding: 16px; }
  /* Архив сессий — раскрывалка под welcome-grid */
  .archive-block { margin-top: 28px; padding: 0 16px; }
  .archive-toggle { width: 100%; background: transparent; border: 1px dashed #30363d; color: #8b949e; padding: 12px 16px; border-radius: 8px; cursor: pointer; font: inherit; font-size: 14px; text-align: center; transition: all 0.15s; }
  .archive-toggle:hover { border-color: #58a6ff; color: #58a6ff; }
  body.theme-light .archive-toggle { border-color: #d0d7de; color: #57606a; }
  body.theme-light .archive-toggle:hover { border-color: #0969da; color: #0969da; }
  .archive-list { margin-top: 12px; display: none; flex-direction: column; gap: 6px; }
  .archive-list.open { display: flex; }
  .archive-item { display: grid; grid-template-columns: 1fr auto; align-items: center; gap: 10px; background: rgba(110,118,129,0.08); border: 1px solid #30363d; border-radius: 6px; padding: 8px 12px; }
  body.theme-light .archive-item { background: #ffffff; border-color: #d0d7de; }
  .archive-item-info { min-width: 0; }
  .archive-item-title { font-size: 13px; color: #c9d1d9; font-weight: 500; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  body.theme-light .archive-item-title { color: #1f2328; }
  .archive-item-cwd { font-size: 11px; color: #6e7681; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  body.theme-light .archive-item-cwd { color: #57606a; }
  .archive-item-meta { font-size: 10px; color: #6e7681; margin-top: 2px; }
  .archive-item-preview { font-size: 11px; color: #8b949e; margin-top: 4px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; font-style: italic; }
  body.theme-light .archive-item-preview { color: #57606a; }
  .archive-item-sid { font-size: 10px; color: #6e7681; font-family: ui-monospace, monospace; }
  .archive-empty { color: #6e7681; font-size: 13px; padding: 16px; text-align: center; }
  .archive-search-wrap { margin-top: 10px; display: none; }
  .archive-search-wrap.open { display: block; }
  .archive-search { width: 100%; background: rgba(110,118,129,0.08); border: 1px solid #30363d; color: #c9d1d9; border-radius: 6px; padding: 8px 12px; font: inherit; font-size: 13px; box-sizing: border-box; }
  .archive-search::placeholder { color: #6e7681; }
  .archive-search:focus { outline: 0; border-color: #58a6ff; }
  body.theme-light .archive-search { background: #ffffff; border-color: #d0d7de; color: #1f2328; }
  body.theme-light .archive-search:focus { border-color: #0969da; }
  .archive-item.hidden { display: none; }
  .new-session-card { display: flex; align-items: center; justify-content: center; background: transparent !important; border: 1.5px solid #ffffff !important; transition: background 0.15s, transform 0.15s; }
  .new-session-card span { font-family: 'UnifrakturCook', 'Pirata One', serif; font-size: 22px; font-weight: 700; color: #ffffff; letter-spacing: 0.04em; text-shadow: 0 0 10px rgba(255,255,255,0.15); line-height: 1.2; }
  .new-session-card:hover { background: rgba(255,255,255,0.05) !important; transform: scale(1.02); }
  body.theme-light .new-session-card { border-color: #0d1117 !important; }
  body.theme-light .new-session-card span { color: #0d1117; text-shadow: 0 0 6px rgba(0,0,0,0.06); }
  body.theme-light .new-session-card:hover { background: rgba(0,0,0,0.04) !important; }
  /* Restricted user (allowedSessionTitles в auth.json) — без админских действий */
  body.restricted-user .new-session-btn,
  body.restricted-user .new-session-card,
  body.restricted-user [data-section="hidden"],
  body.restricted-user [data-section="archived"],
  body.restricted-user #archive-toggle,
  body.restricted-user #upd-overlay,
  body.restricted-user .update-banner,
  body.restricted-user .update-btn { display: none !important; }
  .welcome-empty { color: #6e7681; text-align: center; padding: 60px 20px; font-size: 16px; }
  .panel { background: #0d1117; border: 1px solid #30363d; border-radius: 10px; min-width: 460px; flex: 1 1 0; display: flex; flex-direction: column; max-height: calc(100vh - 60px); overflow: hidden; }
  .panel-header { padding: 12px 16px; display: flex; align-items: center; gap: 8px; cursor: grab; }
  .panel-header:active { cursor: grabbing; }
  .panel-header button, .panel-header .title-block { cursor: pointer; }
  .panel.dragging { opacity: 0.5; }
  .panel.drag-over-left { box-shadow: -3px 0 0 0 #58a6ff inset, -3px 0 0 0 #58a6ff; }
  .panel.drag-over-right { box-shadow: 3px 0 0 0 #58a6ff inset, 3px 0 0 0 #58a6ff; }
  .panel-header .title-block { flex: 1; min-width: 0; cursor: pointer; user-select: none; }
  .panel-header .title-main { font-size: 14px; font-weight: 500; color: #e6edf3; margin-bottom: 2px; word-break: break-word; }
  .panel-header .cwd-line { font-size: 11px; color: #8b949e; word-break: break-all; }
  .panel-header button { background: #21262d; border: 0; color: #c9d1d9; padding: 0; border-radius: 50%; width: 36px; height: 36px; min-width: 36px; cursor: pointer; display: inline-flex; align-items: center; justify-content: center; flex-shrink: 0; }
  .panel-header button:hover { background: #30363d; color: white; }
  /* Status-line в стиле claude code: эмблема ✻ + текст «думает…», между feed и composer */
  /* Высота status-line всегда зарезервирована (~28px), чтобы при смене thinking/waiting/idle
     контент сверху и снизу не дёргался. Когда статус не нужен — visibility:hidden, не display:none. */
  .status-line { display: flex; align-items: center; gap: 8px; padding: 6px 16px 8px; font-family: ui-monospace, "SF Mono", monospace; font-size: 12px; color: #c9d1d9; min-height: 28px; box-sizing: border-box; }
  .status-line.hidden { visibility: hidden; }
  .status-line .claude-mark { color: #f0c674; font-size: 14px; line-height: 1; animation: claude-pulse 1.4s ease-in-out infinite; }
  .status-line.tool .claude-mark { color: #58a6ff; }
  .status-line.waiting .claude-mark { color: #3fb950; animation: none; }
  .status-line.attention .claude-mark { color: #d29922; animation: none; }
  .status-line.limit .claude-mark { color: #f85149; animation: none; font-size: 16px; }
  .status-line .wake-btn { margin-left: auto; background: #1f6feb; border: 0; color: #fff; font-size: 12px; padding: 4px 10px; border-radius: 6px; cursor: pointer; font-family: inherit; }
  .status-line .wake-btn:hover { background: #388bfd; }
  .status-line .wake-btn:disabled { opacity: 0.6; cursor: not-allowed; }
  .status-line .status-text { color: #8b949e; }
  .status-line.tool .status-text { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  @keyframes claude-pulse { 0%,100% { opacity: 1; transform: rotate(0deg); } 50% { opacity: 0.4; transform: rotate(180deg); } }
  body.theme-light .status-line { color: #1f2328; }
  body.theme-light .status-line .status-text { color: #57606a; }
  .panel-header button svg { width: 16px; height: 16px; display: block; }
  .panel-header .interrupt-btn { width: auto; min-width: auto; padding: 0 14px; font-size: 13px; font-weight: 500; color: white; background: #d73a49; border-radius: 18px; height: 36px; letter-spacing: 0.02em; }
  .panel-header .interrupt-btn:hover { background: #cb2431; }
  /* Model-btn — как остальные round buttons (36×36 → auto с pill радиусом), с текстом типа "Opus 5" */
  .panel-header .model-btn { width: auto; min-width: auto; padding: 0 12px; font-size: 12px; font-weight: 500; border-radius: 18px; height: 36px; white-space: nowrap; letter-spacing: 0.02em; position: relative; }
  .panel-header .agent-picker { position: relative; flex: none; }
  .panel-header .agent-btn .agent-icon, .panel-header .agent-menu .agent-icon { display: block; width: 20px; height: 20px; flex: none; object-fit: contain; }
  .panel-header .agent-icon[src$="/agent-kimi.svg"] { background: #141722; border-radius: 5px; padding: 2px; box-sizing: border-box; }
  .panel-header .model-btn:hover, .panel-header .agent-btn:hover { background: #30363d; }
  .panel-header .model-btn.disabled, .panel-header .agent-btn:disabled { opacity: 0.5; cursor: default; }
  .panel-header .agent-btn[aria-busy="true"] { cursor: progress; }
  .panel-header .model-btn.disabled:hover, .panel-header .agent-btn:disabled:hover { background: #21262d; }
  .panel-header .agent-btn.external { background: #1f3a5f; color: #79c0ff; }
  .panel-header .agent-btn.external:hover { background: #284b7a; }
  body.theme-light .panel-header .model-btn, body.theme-light .panel-header .agent-btn { background: #eaeef2; color: #24292f; }
  body.theme-light .panel-header .model-btn:hover, body.theme-light .panel-header .agent-btn:hover { background: #d0d7de; }
  body.theme-light .panel-header .agent-btn.external { background: #ddf4ff; color: #0969da; }
  /* Dropdown с моделями — маленький popup под кнопкой.
     ВАЖНО: перебиваем родительский panel-header button (width:36px, border-radius:50%)
     через специфичные селекторы плюс !important — иначе кнопки-пункты станут круглыми
     36x36 и наложатся друг на друга. */
  .panel-header .model-btn .model-menu, .panel-header .agent-menu { position: absolute; top: 42px; right: 0; background: #21262d; border: 1px solid #30363d; border-radius: 8px; padding: 4px; min-width: 150px; z-index: 100; box-shadow: 0 4px 12px rgba(0,0,0,0.4); display: block; }
  body.theme-light .panel-header .model-menu, body.theme-light .panel-header .agent-menu { background: #ffffff; border-color: #d0d7de; box-shadow: 0 4px 12px rgba(0,0,0,0.15); }
  .panel-header .model-btn .model-menu .model-menu-item, .panel-header .agent-menu .model-menu-item {
    display: block !important;
    width: 100% !important;
    min-width: 0 !important;
    height: auto !important;
    padding: 8px 12px !important;
    background: transparent !important;
    border: 0 !important;
    color: #c9d1d9;
    text-align: left;
    cursor: pointer;
    border-radius: 4px !important;
    font-size: 13px;
    font-family: inherit;
    white-space: nowrap;
  }
  .panel-header .agent-menu .model-menu-item { display: flex !important; align-items: center; justify-content: flex-start; gap: 9px; }
  .agent-mode-status { padding: 6px 12px; font-size: 11px; color: #8b949e; }
  body.theme-light .agent-mode-status { color: #57606a; }
  .agent-terminal { max-height: 38vh; overflow: auto; padding: 6px 14px; font-size: 12px; }
  .agent-terminal summary { cursor: pointer; }
  .agent-terminal pre { white-space: pre-wrap; overflow-wrap: anywhere; }
  body.theme-light .panel-header .model-menu-item { color: #24292f; }
  .panel-header .model-menu-item:hover { background: #30363d !important; color: white; }
  body.theme-light .panel-header .model-menu-item:hover { background: #f6f8fa !important; color: #24292f; }
  .panel-header .model-menu-item.current { color: #58a6ff; font-weight: 500; }
  body.theme-light .panel-header .model-menu-item.current { color: #0969da; }
  .model-menu-row { display: flex; align-items: center; gap: 4px; }
  .model-menu-row .model-menu-item { flex: 1; }
  .effort-pills { display: flex; gap: 2px; padding-right: 4px; }
  .effort-pill { width: auto !important; min-width: 0 !important; height: 22px !important; padding: 0 6px !important; border-radius: 4px !important; font-size: 11px !important; background: #30363d !important; color: #8b949e !important; border: 0; cursor: pointer; }
  .effort-pill:hover { background: #388bfd !important; color: #fff !important; }
  .effort-pill.current { background: #1f6feb !important; color: #fff !important; font-weight: 600; }
  body.theme-light .effort-pill { background: #eaeef2 !important; color: #57606a !important; }
  body.theme-light .effort-pill.current { background: #0969da !important; color: #fff !important; }
  .panel-header .close-btn:hover { background: #d73a49; color: white; }
  .warn { background: #321c1c; color: #f0c674; padding: 8px 14px; font-size: 12px; border-bottom: 1px solid #30363d; }
  .warn.self { background: #1f1633; color: #a371f7; }
  .warn.kid-locked { background: rgba(210,153,34,0.12); color: #d29922; border-bottom-color: rgba(210,153,34,0.35); }
  .warn.kid-locked .kid-override-btn { margin-left: 12px; padding: 4px 12px; background: rgba(248,81,73,0.15); border: 1px solid rgba(248,81,73,0.4); color: #f85149; border-radius: 4px; font: inherit; cursor: pointer; font-size: 12px; }
  .warn.kid-locked .kid-override-btn:hover { background: rgba(248,81,73,0.25); }
  .warn.kid-locked .kid-override-btn:disabled { opacity: 0.6; cursor: default; }
  .feed { flex: 1; overflow-y: auto; padding: 14px 16px; }

  .feed > * { max-width: 900px; margin-left: auto; margin-right: auto; }
  .msg { margin-bottom: 12px; }
  .msg .who { font-size: 11px; color: #6e7681; margin-bottom: 4px; font-weight: 500; text-transform: uppercase; letter-spacing: 0.05em; }
  .msg.user .who { color: #58a6ff; }
  .msg.assistant .who { color: #c9d1d9; }
  .msg.tool .who, .msg.progress .who { color: #8b949e; }
  /* Визуальное выделение user/assistant — чтобы в потоке TOOL-сообщений легко
     находить свои реплики и ответы Claude. Только цветной кант слева, без фона.
     Синий для user, зелёный для assistant. Tool остаётся плоским. */
  .msg.user, .msg.assistant { border-left: 3px solid transparent; padding: 8px 12px; }
  .msg.user { border-left-color: #58a6ff; }
  .msg.assistant { border-left-color: #3fb950; }
  .msg .body { white-space: pre-wrap; word-break: break-word; font-size: 13px; line-height: 1.5; -webkit-user-select: text; user-select: text; -webkit-touch-callout: default; }
  .msg.tool .body { color: #8b949e; font-size: 12px; }
  .msg.question .who { color: #58a6ff; }
  /* Синяя «информационная» плашка с акцентной левой полосой (вариант V3). */
  .q-card { background: rgba(56,139,253,0.12); border: 1px solid rgba(56,139,253,0.55); border-left: 4px solid #58a6ff; border-radius: 8px; padding: 12px 14px; }
  .msg.question.answered .q-card { background: rgba(63,185,80,0.12); border-color: rgba(63,185,80,0.65); border-left-color: #3fb950; }
  .q-card.submitting { background: rgba(63,185,80,0.10); border-color: rgba(63,185,80,0.55); border-left-color: #3fb950; }
  .q-header { font-size: 11px; color: #79c0ff; text-transform: uppercase; letter-spacing: 0.05em; margin-bottom: 6px; font-weight: 700; }
  .msg.question.answered .q-header { color: #3fb950; }
  .q-step { display: inline-block; background: #58a6ff; color: #0d1117; padding: 1px 8px; border-radius: 10px; font-weight: 700; margin-right: 2px; }
  .msg.question.answered .q-step { background: #3fb950; }
  body.theme-light .q-step { background: #0969da; color: #ffffff; }
  body.theme-light .msg.question.answered .q-step { background: #1f883d; }
  .q-question { font-size: 15px; color: #f0f6fc; font-weight: 600; margin-bottom: 10px; line-height: 1.4; }
  .q-question pre { font-weight: 400; font-size: 12px; background: rgba(13,17,23,0.65); border: 1px solid rgba(48,54,61,0.8); border-radius: 6px; padding: 8px 10px; margin: 8px 0 2px; max-height: 220px; overflow: auto; white-space: pre-wrap; word-break: break-all; }
  body.theme-light .q-question pre { background: rgba(246,248,250,0.9); border-color: #d0d7de; color: #1f2328; }
  .q-opts { display: flex; flex-direction: column; gap: 6px; }
  .q-opt { display: block; width: 100%; text-align: left; background: #161b22; border: 1px solid #30363d; border-radius: 6px; padding: 8px 12px; color: #c9d1d9; font: inherit; cursor: default; transition: all 0.15s; position: relative; }
  button.q-opt.active { cursor: pointer; }
  button.q-opt.active:hover { background: #1f2937; border-color: #58a6ff; transform: translateY(-1px); }
  .q-num { display: inline-block; min-width: 18px; height: 18px; line-height: 18px; text-align: center; background: #30363d; border-radius: 50%; color: #58a6ff; font-size: 11px; font-weight: 700; margin-right: 8px; vertical-align: middle; }
  button.q-opt.active:hover .q-num { background: #58a6ff; color: #0d1117; }
  .q-label { font-weight: 500; }
  .q-desc { font-size: 12px; color: #8b949e; margin-top: 4px; padding-left: 26px; line-height: 1.4; }
  /* Высота q-status всегда зарезервирована — чтобы при смене текста или появлении/исчезновении
     карточка не «прыгала», а кнопка-действий не сдвигалась под пальцем. */
  .q-status { margin-top: 10px; font-size: 12px; color: #79c0ff; min-height: 18px; display: flex; align-items: center; }
  .msg.question.answered .q-status { color: #3fb950; }
  .q-status.multitab { background: rgba(56,139,253,0.10); border: 1px solid rgba(56,139,253,0.45); border-radius: 6px; padding: 8px 12px; color: #79c0ff; min-height: 36px; }
  /* Q-actions тоже фиксированной высоты — кнопки не дёргаются вертикально при смене состояния. */
  .q-actions { display: flex; gap: 8px; margin-top: 12px; min-height: 36px; align-items: center; }
  .q-rawkey { background: #21262d; border: 1px solid #30363d; color: #c9d1d9; padding: 8px 16px; border-radius: 6px; cursor: pointer; font: inherit; font-size: 13px; }
  .q-rawkey:hover { background: #2d333b; border-color: #58a6ff; }
  .q-rawkey.q-esc { color: #f85149; border-color: rgba(248,81,73,0.4); margin-left: auto; }
  .q-rawkey.q-esc:hover { background: rgba(248,81,73,0.15); border-color: #f85149; }
  .q-next-tab, .q-final-submit { background: #238636; border: 0; color: #fff; padding: 8px 18px; border-radius: 6px; cursor: pointer; font: inherit; font-weight: 500; font-size: 13px; }
  .q-next-tab:hover, .q-final-submit:hover { background: #2ea043; }
  .q-next-tab:disabled { opacity: 0.5; cursor: not-allowed; }
  .q-opt.picked { background: rgba(63,185,80,0.08); border-color: rgba(63,185,80,0.45); }
  .q-check { display: inline-block; width: 16px; color: #3fb950; margin-right: 6px; font-weight: 700; }
  /* двушаговая логика: подсветка выбранной опции + кнопки подтвердить/отмена */
  button.q-opt.selected { background: rgba(63,185,80,0.15); border-color: #3fb950; box-shadow: 0 0 0 1px rgba(63,185,80,0.35); }
  button.q-opt.selected .q-num { background: #3fb950; color: #0d1117; }
  /* Кнопки всегда видимы и всегда полностью отрисованы.
     Если нет выбора — клик игнорируется на JS-уровне; чтобы не было визуальной игры
     с opacity при ре-рендерах, не применяем никаких dim-стилей.
     Высота q-actions фиксируется выше (min-height 36) — чтобы кнопки не сдвигались
     по вертикали при смене состояния карточки. */
  .q-confirm { background: #238636; border: 0; color: #fff; padding: 8px 16px; border-radius: 6px; cursor: pointer; font: inherit; font-weight: 500; }
  .q-confirm:hover { background: #2ea043; }
  .q-confirm:disabled { opacity: 0.6; cursor: not-allowed; }
  .q-cancel { background: transparent; border: 1px solid #30363d; color: #c9d1d9; padding: 8px 16px; border-radius: 6px; cursor: pointer; font: inherit; }
  .q-cancel:hover { border-color: #f85149; color: #f85149; }
  /* free-text-answered: пользовательский текст в плашке, без input */
  .q-opt.free-text-answered .q-label { white-space: pre-wrap; word-break: break-word; font-style: normal; color: #c9d1d9; }
  /* Все плашки опций имеют одинаковую минимальную высоту — даже если текст ответа короткий,
     плашка не должна быть тоньше остальных. Если текста больше — плашка вырастет. */
  .q-opt { min-height: 56px; box-sizing: border-box; }
  /* free-text option (открытый): внутри кнопки текстовый input */
  button.q-opt.free-text { padding-bottom: 8px; }
  button.q-opt.free-text .q-label { font-style: italic; color: #8b949e; }
  button.q-opt.free-text.selected .q-label { color: #c9d1d9; }
  .q-free-input { display: block; width: calc(100% - 26px); margin: 8px 0 0 26px; background: #0d1117; border: 1px solid #30363d; border-radius: 4px; padding: 6px 10px; color: #c9d1d9; font: inherit; font-style: normal; box-sizing: border-box; }
  .q-free-input:focus { outline: none; border-color: #58a6ff; box-shadow: 0 0 0 2px rgba(88,166,255,0.2); }
  button.q-opt.free-text.selected .q-free-input { border-color: #3fb950; }
  button.q-opt.free-text.selected .q-free-input:focus { border-color: #58a6ff; }
  /* Бейдж «?» на карточке сессии */
  .card.has-question { box-shadow: 0 0 0 2px rgba(56,139,253,0.55); border-left-color: #58a6ff !important; }
  .card .q-badge { display: none; }
  .card.has-question .q-badge { display: inline-block; margin-left: 6px; color: #58a6ff; font-weight: 700; animation: q-pulse 1.6s ease-in-out infinite; font-size: 14px; }
  @keyframes q-pulse { 0%,100% { opacity: 1; } 50% { opacity: 0.35; } }
  .msg .body pre.code-block { background: #161b22; border: 1px solid #30363d; border-radius: 6px; padding: 8px 10px; overflow-x: auto; font: 12px/1.45 ui-monospace, "SF Mono", monospace; color: #c9d1d9; margin: 6px 0; white-space: pre; }
  .msg .body .code-wrap.action { position: relative; }
  .msg .body .code-wrap.action pre.code-block { background: rgba(255,193,7,0.08); border: 2px solid #f0c674; color: #f0c674; box-shadow: 0 0 0 4px rgba(240,198,116,0.08); }
  .msg .body .action-label { font-size: 12px; font-weight: 600; color: #f0c674; padding: 4px 2px; letter-spacing: 0.03em; text-transform: uppercase; }
  .msg .body code.inline-code { background: rgba(110,118,129,0.15); border-radius: 3px; padding: 1px 5px; font: 12px ui-monospace, monospace; color: #79c0ff; cursor: pointer; transition: background 0.15s; }
  .msg .body code.inline-code:hover { background: rgba(110,118,129,0.35); }
  .msg .body code.inline-code.copied { background: rgba(63,185,80,0.25); color: #3fb950; }
  .code-wrap { position: relative; }
  .code-wrap .copy-btn { position: absolute; top: 6px; right: 6px; background: rgba(33,38,45,0.85); border: 1px solid #30363d; color: #8b949e; border-radius: 4px; padding: 3px 6px; cursor: pointer; opacity: 0; transition: opacity 0.15s; display: inline-flex; align-items: center; justify-content: center; }
  .code-wrap:hover .copy-btn { opacity: 0.9; }
  .code-wrap .copy-btn:hover { background: #30363d; color: white; opacity: 1; }
  .code-wrap .copy-btn.copied { opacity: 1; color: #3fb950; }
  .code-wrap .copy-btn svg { width: 12px; height: 12px; display: block; }
  /* Кнопка «открыть в Finder» в fenced-блоке (для одной строки-пути) — справа, левее copy-btn */
  .code-wrap > .folder-open-btn { position: absolute; top: 6px; right: 38px; background: rgba(33,38,45,0.85); border: 1px solid #30363d; color: #8b949e; border-radius: 4px; padding: 3px 6px; cursor: pointer; opacity: 0; transition: opacity 0.15s; display: inline-flex; align-items: center; justify-content: center; margin-left: 0; vertical-align: top; }
  .code-wrap:hover > .folder-open-btn { opacity: 0.9; }
  .code-wrap > .folder-open-btn:hover { background: #1f6feb; color: white; border-color: #1f6feb; opacity: 1; }
  .code-wrap > .folder-open-btn svg { width: 12px; height: 12px; display: block; }
  .msg.tool .body code.inline-code { color: #d2a8ff; }
  .msg .body b { font-weight: 600; color: #e6edf3; }
  .msg .body i { font-style: italic; }
  .msg .body a { color: #58a6ff; text-decoration: none; word-break: break-all; }
  .msg .body a:hover { text-decoration: underline; }
  .msg .body .link-copy { background: #21262d; border: 1px solid #444c56; color: #c9d1d9; border-radius: 4px; padding: 2px 6px; cursor: pointer; margin-left: 5px; vertical-align: middle; transition: background 0.15s; display: inline-flex; align-items: center; }
  .msg .body .link-copy:hover { background: #2ea043; color: white; border-color: #2ea043; }
  .msg .body .link-copy.copied { background: #238636; border-color: #238636; color: white; }
  .msg .body .link-copy svg { width: 14px; height: 14px; display: block; }
  .msg .body .folder-open-btn { background: #21262d; border: 1px solid #444c56; color: #c9d1d9; border-radius: 4px; padding: 1px 5px; cursor: pointer; margin-left: 4px; vertical-align: middle; transition: background 0.15s; display: inline-flex; align-items: center; }
  .msg .body .folder-open-btn:hover { background: #1f6feb; color: white; border-color: #1f6feb; }
  .msg .body .folder-open-btn.find { border-style: dashed; }
  .msg .body .folder-open-btn.find:hover { border-style: solid; }
  .msg .body .folder-open-btn.opened { background: #2ea043; color: white; border-color: #2ea043; }
  .msg .body .folder-open-btn svg { width: 13px; height: 13px; display: block; }
  body.theme-light .msg .body .folder-open-btn { background: #eaeef2; border-color: #d0d7de; color: #1f2328; }
  body.theme-light .msg .body .folder-open-btn:hover { background: #0969da; color: white; border-color: #0969da; }
  .msg .body h1, .msg .body h2, .msg .body h3 { font-size: 14px; font-weight: 600; color: #e6edf3; margin: 8px 0 4px; }
  .msg .body ul, .msg .body ol { margin: 4px 0 4px 20px; padding: 0; }
  .msg .body li { margin: 2px 0; }
  .composer-wrap { display: flex; flex-direction: column; gap: 4px; position: relative; }
  .cmd-menu { position: absolute; bottom: calc(100% + 6px); left: 8px; right: 8px; background: #161b22; border: 1px solid #30363d; border-radius: 12px; max-height: 260px; overflow-y: auto; z-index: 10; display: none; box-shadow: 0 8px 24px rgba(0,0,0,0.4); }
  .cmd-menu.show { display: block; }
  .cmd-item { padding: 10px 14px; cursor: pointer; display: flex; flex-direction: column; gap: 2px; }
  .cmd-item:hover, .cmd-item.active { background: #21262d; }
  .cmd-name { font-family: ui-monospace, "SF Mono", monospace; color: #58a6ff; font-size: 13px; font-weight: 500; }
  .cmd-desc { color: #8b949e; font-size: 11px; }
  .send-error { color: #f85149; font-size: 11px; padding: 4px 14px 0; }
  .send-hint { color: #3fb950; font-size: 12px; padding: 4px 14px 0; }
  .attachments { display: flex; flex-wrap: wrap; gap: 4px; padding: 4px 12px 0; }
  .chip { display: inline-flex; align-items: center; gap: 4px; background: #21262d; border: 1px solid #30363d; border-radius: 12px; padding: 2px 4px 2px 8px; font-size: 11px; color: #c9d1d9; }
  .chip-remove { background: transparent; border: 0; color: #8b949e; cursor: pointer; padding: 0 4px; font-size: 14px; line-height: 1; }
  .chip-remove:hover { color: #f85149; }
  .panel.drag-over { outline: 2px dashed #58a6ff; outline-offset: -4px; }
  .composer { padding: 8px 10px; display: flex; gap: 8px; align-items: flex-end; }
  .attach-btn, .mic-btn { background: #21262d; border: 0; color: #c9d1d9; padding: 0; border-radius: 50%; cursor: pointer; display: inline-flex; align-items: center; justify-content: center; width: 40px; height: 40px; min-width: 40px; flex-shrink: 0; }
  .attach-btn:hover, .mic-btn:hover { background: #30363d; color: white; }
  .attach-btn svg, .mic-btn > svg.mic-icon { width: 18px; height: 18px; display: block; }
  .mic-btn { position: relative; transition: transform 0.2s cubic-bezier(0.4, 0, 0.2, 1), box-shadow 0.2s; transform-origin: center right; }
  /* v1.0.70: waves теперь inline-SVG с SMIL <animate> внутри — HTML span'ы внутри
     <button> на iOS Safari не рендерились ни в flex-layout, ни как absolute-overlay,
     ни без анимации (проверено v1.0.62-69). SVG rect + SMIL идут через отдельный
     rendering pipeline и стабильно работают в iOS PWA. */
  .mic-btn.recording { background: #d73a49; color: #fff; z-index: 5; animation: mic-glow 1.2s ease-in-out infinite; }
  .mic-btn .mic-icon { transition: opacity 0.15s; }
  .mic-btn.recording .mic-icon { opacity: 0; }
  .mic-btn svg.rec-waves { position: absolute; top: 50%; left: 50%; transform: translate(-50%, -50%); width: 60%; height: 55%; opacity: 0; pointer-events: none; transition: opacity 0.15s; display: block; overflow: visible; }
  .mic-btn.recording svg.rec-waves { opacity: 1; }
  .mic-btn svg.mic-spin { position: absolute; top: 50%; left: 50%; transform: translate(-50%, -50%); width: 55%; height: 55%; opacity: 0; pointer-events: none; transition: opacity 0.15s; display: block; }
  .mic-btn.transcribing svg.mic-spin { opacity: 1; animation: spin 1s linear infinite; }
  .mic-btn.transcribing svg.mic-icon { opacity: 0; }
  /* Pulsing ring вокруг recording-кнопки — визуально «дышит» и выделяется, без transform на родителе. */
  @keyframes mic-glow {
    0%, 100% { box-shadow: 0 0 0 6px rgba(215,58,73,0.28), 0 0 0 14px rgba(215,58,73,0.1), 0 0 20px rgba(215,58,73,0.5); }
    50% { box-shadow: 0 0 0 10px rgba(215,58,73,0.4), 0 0 0 22px rgba(215,58,73,0.15), 0 0 32px rgba(215,58,73,0.7); }
  }
  .mic-btn.transcribing { background: linear-gradient(135deg, #58a6ff, #1f6feb); color: #fff; }
  @keyframes spin { from { transform: rotate(0deg) } to { transform: rotate(360deg) } }
  .mic-btn.transcribing > svg.mic-icon { animation: spin 1s linear infinite; }
  .composer textarea { flex: 1; background: #161b22; border: 1px solid #30363d; color: #c9d1d9; border-radius: 22px; padding: 10px 16px; font: 13px/1.4 -apple-system, sans-serif; resize: none; height: 40px; min-height: 40px; max-height: 50vh; overflow-y: auto; box-sizing: border-box; }
  .composer textarea:focus { outline: none; border-color: #58a6ff; }
  .composer .send-btn { background: #58a6ff; border: 0; color: white; padding: 0; border-radius: 50%; cursor: pointer; width: 40px; height: 40px; min-width: 40px; display: inline-flex; align-items: center; justify-content: center; }
  .composer .send-btn:hover { background: #79b8ff; }
  .composer .send-btn:disabled { background: #30363d; color: #6e7681; cursor: not-allowed; }
  .composer .send-btn svg { width: 16px; height: 16px; display: block; transform: translateX(-1px); }

  /* === Mobile (≤768px): tweaks for narrow screens === */
  @media (max-width: 768px) {
    body { padding: 0; }
    .topbar { padding: max(10px, env(safe-area-inset-top, 10px)) 12px 8px; }
    .welcome { padding: 16px 12px 100px; }
    .welcome-grid { grid-template-columns: 1fr; gap: 10px; }
    .welcome-grid .card { padding: 14px; }
    .meta { padding: 0 12px 8px; font-size: 11px; margin: 0; }
    .card { padding: 10px 12px; }
    .title { font-size: 13px; -webkit-line-clamp: 2; }
    .cwd { font-size: 10px; margin-bottom: 6px; }
    .cwd.big { font-size: 12px; }
    .row { font-size: 11px; }
    .badge { font-size: 9px; }

    /* Active panel takes full viewport on mobile */
    body { min-height: 100vh; height: auto; max-height: none; overflow: visible; }
    #panels { flex-direction: column; gap: 0; min-height: auto; padding: 0; overflow: visible; flex: 1; }
    #panels:empty { padding: 20px; }
    #panels:empty::before { font-size: 12px; padding: 0; text-align: center; }
    .panel { width: 100%; min-width: 0; max-height: none; height: calc(100vh - 56px - env(safe-area-inset-top, 0)); flex: 0 0 auto; border-radius: 0; border: 0; }
    .panel-header { padding: 10px 12px; gap: 6px; }
    .panel-header .title-main { font-size: 13px; }
    .panel-header .cwd-line { font-size: 10px; }
    .panel-header button { width: 40px; height: 40px; min-width: 40px; }
    .panel-header button svg { width: 17px; height: 17px; }
    .panel-header .focus-btn { display: none; }  /* Mac-only feature, hide on iPhone */
    /* Model-btn на мобилке: текстовая кнопка, не круглая. Правило .panel-header button выше
       ставит фиксированные 40px — перебиваем обратно на auto. Шрифт мельче, паддинг уже,
       чтобы вместе с Stop и X влезало в узкую шапку. */
    .panel-header .model-btn { width: auto !important; min-width: auto !important; height: 40px; padding: 0 10px; font-size: 11px; }
    /* Dropdown прижимаем к правому краю панели и ограничиваем шириной вьюпорта */
    .panel-header .model-btn .model-menu, .panel-header .agent-menu { top: 46px; right: 0; min-width: 130px; max-width: calc(100vw - 24px); }
    .panel-header .agent-menu { left: 0; right: auto; }
    .panel-header .model-btn .model-menu .model-menu-item, .panel-header .agent-menu .model-menu-item { padding: 11px 12px !important; font-size: 14px; }
    .feed { padding: 12px; }
    .msg { margin-bottom: 10px; }
    .msg .body { font-size: 13px; }
    /* padding-bottom: env() как основной источник (когда iOS его не сбросил) +
       JS-probe --safe-bottom как резерв (устанавливается в measureSafeBottom).
       Без хардкод-минимума — иначе создаётся визуально лишний отступ. */
    .composer-wrap { padding-bottom: max(env(safe-area-inset-bottom, 0px), var(--safe-bottom, 0px)); background: #0d1117; }
    .composer { padding: 6px 8px; gap: 6px; align-items: flex-end; }
    .composer textarea { font-size: 16px; padding: 10px 18px; border-radius: 22px; height: 44px; min-height: 44px; line-height: 1.3; }  /* 16px prevents iOS zoom */
    .composer .send-btn, .attach-btn, .mic-btn { width: 44px; height: 44px; min-width: 44px; min-height: 44px; flex-shrink: 0; }
    .attach-btn svg, .mic-btn > svg.mic-icon { width: 20px; height: 20px; }
    .composer .send-btn svg { width: 18px; height: 18px; }
  }

  /* === Tablet (769-1100px): one panel at a time, but with desktop typography === */
  @media (min-width: 769px) and (max-width: 1100px) {
    #panels { flex-direction: column; overflow-x: hidden; overflow-y: auto; min-height: auto; }
    .panel { min-width: 0; width: 100%; max-height: calc(100vh - 80px); flex: 0 0 auto; }
  }

  /* === Light theme === */
  body.theme-light { color-scheme: light; background: #f6f8fa; color: #1f2328; }
  html:has(body.theme-light) { background: #f6f8fa; }
  body.theme-light h1, body.theme-light .drawer-title, body.theme-light .welcome-btn { color: #0d1117; text-shadow: none; }
  body.theme-light h1 .blood { display: none; }
  body.theme-light .menu-btn { background: #eaeef2; color: #1f2328; }
  body.theme-light .menu-btn:hover { background: #d0d7de; }
  body.theme-light .meta { color: #57606a; }
  body.theme-light #drawer { background: #ffffff; border-right-color: #d0d7de; }
  body.theme-light .drawer-head { border-bottom-color: #d0d7de; }
  body.theme-light .drawer-section { border-bottom-color: #eaeef2; }
  body.theme-light .drawer-section-head { color: #1f2328; }
  body.theme-light .drawer-section-head:hover { background: #f6f8fa; }
  body.theme-light .drawer-section-head .drawer-chevron { color: #57606a; }
  body.theme-light .drawer-item { color: #1f2328; }
  body.theme-light .drawer-item:hover { background: #f6f8fa; }
  body.theme-light .drawer-close { color: #1f2328; }
  body.theme-light .card { background: #ffffff; border-color: #d0d7de; color: #1f2328; }
  body.theme-light .card:hover { background: #f6f8fa; }
  body.theme-light .card.open { background: #ddf4ff; border-color: #0969da; }
  body.theme-light .card .title { color: #0d1117; }
  body.theme-light .card .cwd { color: #57606a; }
  body.theme-light .badge { background: #eaeef2; color: #57606a; }
  body.theme-light .panel { background: #ffffff; border-color: #d0d7de; }
  body.theme-light .panel-header .title-main { color: #0d1117; }
  body.theme-light .panel-header .cwd-line { color: #57606a; }
  body.theme-light .panel-header button { background: #eaeef2; color: #57606a; }
  body.theme-light .panel-header button:hover { background: #d0d7de; color: #1f2328; }
  body.theme-light .panel-header .interrupt-btn { background: #d73a49; color: white; }
  body.theme-light .panel-header .interrupt-btn:hover { background: #cb2431; color: white; }
  body.theme-light .msg .who { color: #57606a; }
  body.theme-light .msg.user .who { color: #0550ae; }
  body.theme-light .msg.tool .who, body.theme-light .msg.progress .who { color: #424a53; }
  /* Светлая тема: тот же кант, только оттенки чуть темнее для контраста с белым. */
  body.theme-light .msg.user { border-left-color: #0969da; }
  body.theme-light .msg.assistant { border-left-color: #1f883d; }
  body.theme-light .msg .body { color: #1f2328; }
  body.theme-light .msg .body b { color: #0d1117; }
  body.theme-light .msg .body h1, body.theme-light .msg .body h2, body.theme-light .msg .body h3 { color: #0d1117; }
  /* === Светлая тема: опросы (AskUserQuestion) — синяя информационная плашка с левой полосой === */
  body.theme-light .msg.question .who { color: #0969da; }
  body.theme-light .q-card { background: rgba(9,105,218,0.08); border-color: rgba(9,105,218,0.55); border-left: 4px solid #0969da; }
  body.theme-light .msg.question.answered .q-card { background: rgba(31,136,61,0.10); border-color: rgba(31,136,61,0.6); border-left-color: #1f883d; }
  body.theme-light .q-card.submitting { background: rgba(31,136,61,0.08); border-color: rgba(31,136,61,0.5); border-left-color: #1f883d; }
  body.theme-light .q-header { color: #0969da; }
  body.theme-light .msg.question.answered .q-header { color: #1f883d; }
  body.theme-light .q-question { color: #0d1117; }
  body.theme-light .q-opt { background: #ffffff; border-color: #d0d7de; color: #1f2328; }
  body.theme-light button.q-opt.active:hover { background: #f6f8fa; border-color: #0969da; }
  body.theme-light .q-num { background: #eaeef2; color: #0969da; }
  body.theme-light button.q-opt.active:hover .q-num { background: #0969da; color: #ffffff; }
  body.theme-light .q-desc { color: #57606a; }
  body.theme-light .q-status { color: #0969da; }
  body.theme-light .msg.question.answered .q-status { color: #1f883d; }
  body.theme-light .q-status.multitab { background: rgba(9,105,218,0.10); border-color: rgba(9,105,218,0.45); color: #0969da; }
  body.theme-light .q-rawkey { background: #eaeef2; border-color: #d0d7de; color: #1f2328; }
  body.theme-light .q-rawkey:hover { background: #ffffff; border-color: #0969da; }
  body.theme-light .q-rawkey.q-esc { color: #cf222e; border-color: rgba(207,34,46,0.4); }
  body.theme-light .q-rawkey.q-esc:hover { background: rgba(207,34,46,0.1); border-color: #cf222e; }
  body.theme-light button.q-opt.selected { background: rgba(31,136,61,0.12); border-color: #1f883d; box-shadow: 0 0 0 1px rgba(31,136,61,0.35); }
  body.theme-light button.q-opt.selected .q-num { background: #1f883d; color: #ffffff; }
  body.theme-light .q-confirm { background: #1f883d; }
  body.theme-light .q-confirm:hover { background: #2c9c4d; }
  body.theme-light .q-cancel { border-color: #d0d7de; color: #1f2328; }
  body.theme-light .q-cancel:hover { border-color: #cf222e; color: #cf222e; }
  body.theme-light .q-opt.picked { background: rgba(31,136,61,0.10); border-color: rgba(31,136,61,0.55); }
  body.theme-light .q-opt.free-text-answered .q-label { color: #1f2328; }
  body.theme-light button.q-opt.free-text .q-label { color: #6e7681; }
  body.theme-light button.q-opt.free-text.selected .q-label { color: #1f2328; }
  body.theme-light .q-free-input { background: #ffffff; border-color: #d0d7de; color: #1f2328; }
  body.theme-light .q-free-input:focus { border-color: #0969da; box-shadow: 0 0 0 2px rgba(9,105,218,0.2); }
  body.theme-light button.q-opt.free-text.selected .q-free-input { border-color: #1f883d; }
  body.theme-light button.q-opt.free-text.selected .q-free-input:focus { border-color: #0969da; }
  body.theme-light .q-next-tab, body.theme-light .q-final-submit { background: #1f883d; }
  body.theme-light .q-next-tab:hover, body.theme-light .q-final-submit:hover { background: #2c9c4d; }
  body.theme-light .card.has-question { box-shadow: 0 0 0 2px rgba(9,105,218,0.55); border-left-color: #0969da !important; }
  body.theme-light .card.has-question .q-badge { color: #0969da; }
  body.theme-light .msg.tool .body { color: #24292f; }
  body.theme-light .msg.tool .body code.inline-code { color: #4c1d95; background: rgba(175,184,193,0.25); }
  body.theme-light .msg .body code.inline-code { background: rgba(175,184,193,0.2); color: #0550ae; }
  body.theme-light .msg .body pre.code-block { background: #f6f8fa; border-color: #d0d7de; color: #1f2328; }
  body.theme-light .msg .body .code-wrap.action pre.code-block { background: #fff8dc; border-color: #d29922; color: #4d2d00; box-shadow: 0 0 0 4px rgba(210,153,34,0.15); }
  body.theme-light .msg .body .action-label { color: #9a6700; }
  body.theme-light .msg .body a { color: #0969da; }
  body.theme-light .composer-wrap { background: #ffffff; }
  body.theme-light .composer textarea { background: #f6f8fa; border-color: #d0d7de; color: #1f2328; }
  body.theme-light .composer textarea:focus { border-color: #0969da; }
  body.theme-light .attach-btn, body.theme-light .mic-btn { background: #eaeef2; color: #57606a; }
  body.theme-light .attach-btn:hover, body.theme-light .mic-btn:hover { background: #d0d7de; }
  /* Светлая тема при записи — фон чисто красный (как в тёмной), белые полоски эквалайзера контрастны.
     Specificity-фикс: body.theme-light .mic-btn (0,2,1) перебивает .mic-btn.recording (0,2,0), поэтому нужен явный override. */
  body.theme-light .mic-btn.recording { background: #d73a49; color: #fff; }  /* box-shadow задаёт keyframes mic-glow */
  body.theme-light .send-btn { background: #0969da; }
  body.theme-light input { background: #ffffff; border-color: #d0d7de; color: #1f2328; }
  body.theme-light input::placeholder { color: #6e7681; }
  body.theme-light .login-box button { background: #eaeef2; color: #1f2328; }
  body.theme-light .login-box button:hover { background: #d0d7de; }
  body.theme-light .cmd-menu { background: #ffffff; border-color: #d0d7de; }
  body.theme-light .cmd-item:hover, body.theme-light .cmd-item.active { background: #f6f8fa; }
  body.theme-light .cmd-name { color: #0969da; }
  body.theme-light .cmd-desc { color: #57606a; }
  body.theme-light .toggle { background: #d0d7de; }
  body.theme-light .toggle.on { background: #1f883d; }
  body.theme-light .update-modal-inner { background: #ffffff; border-color: #d0d7de; }
  body.theme-light .update-modal h2 { color: #0d1117; }
  body.theme-light .update-versions, body.theme-light .update-notes-title { color: #57606a; }
  body.theme-light .update-notes { color: #1f2328; }
  body.theme-light .upd-cancel { background: #eaeef2; color: #1f2328; }
  body.theme-light .empty { color: #57606a; }
  body.theme-light .welcome-empty { color: #57606a; }
</style>
</head>
<body>
<div id="upd-overlay" style="display:none">
  <div class="upd-content">
    <div class="upd-title">Обновление</div>
    <div class="upd-bar-bg"><div class="upd-bar" id="upd-bar"></div></div>
    <div class="upd-percent" id="upd-percent">0%</div>
  </div>
</div>
<div id="conn-modal" class="conn-modal" style="display:none">
  <div class="conn-modal-inner">
    <div class="conn-icon" id="conn-icon"></div>
    <h2 class="conn-title" id="conn-title">Нет связи</h2>
    <p class="conn-detail" id="conn-detail"></p>
    <button class="conn-retry" id="conn-retry">Повторить</button>
  </div>
</div>
<div class="topbar">
  <button id="menu-btn" class="menu-btn">
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="3" y1="6" x2="21" y2="6"/><line x1="3" y1="12" x2="21" y2="12"/><line x1="3" y1="18" x2="21" y2="18"/></svg>
    <span class="menu-dot" id="menu-dot" style="display:none"></span>
  </button>
  <h1><span id="logo-home" class="logo-text">CC Dashboard<span class="blood" aria-hidden="true">CC Dashboard</span></span></h1>
  <button id="topbar-theme-btn" class="menu-btn" title="Сменить тему" aria-label="Сменить тему">
    <svg id="topbar-theme-sun" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="display:none; width:20px; height:20px;"><circle cx="12" cy="12" r="4"/><line x1="12" y1="2" x2="12" y2="5"/><line x1="12" y1="19" x2="12" y2="22"/><line x1="2" y1="12" x2="5" y2="12"/><line x1="19" y1="12" x2="22" y2="12"/><line x1="4.5" y1="4.5" x2="6.6" y2="6.6"/><line x1="17.4" y1="17.4" x2="19.5" y2="19.5"/><line x1="4.5" y1="19.5" x2="6.6" y2="17.4"/><line x1="17.4" y1="6.6" x2="19.5" y2="4.5"/></svg>
    <svg id="topbar-theme-moon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="display:none; width:20px; height:20px;"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>
  </button>
  <button id="push-btn" style="display:none"></button>
  <button id="update-btn" style="display:none"></button>
</div>
<div id="rename-modal" class="update-modal" style="display:none">
  <div class="ns-modal-inner">
    <h2 class="ns-title">Переименовать</h2>
    <input id="rn-name" type="text" class="ns-input" placeholder="Новое название сессии" autocomplete="off" autocapitalize="off" autocorrect="off" />
    <div id="rn-error" class="ns-error"></div>
    <div class="ns-actions">
      <button class="ns-btn ns-btn-secondary" id="rn-cancel">Отмена</button>
      <button class="ns-btn ns-btn-primary" id="rn-apply">Переименовать</button>
    </div>
  </div>
</div>
<div id="close-session-modal" class="update-modal" style="display:none">
  <div class="ns-modal-inner">
    <h2 class="ns-title">Закрыть сессию?</h2>
    <p id="cs-text" style="color:#8b949e; font-size:13px; text-align:center; margin:0;">Что сделать с этой сессией?</p>
    <div id="cs-error" class="ns-error"></div>
    <div class="ns-actions" style="flex-direction:column; gap:8px;">
      <button class="ns-btn ns-btn-secondary" id="cs-hide">Перенести в закрытые</button>
      <button class="ns-btn" id="cs-delete" style="background:#d73a49;color:#fff">Удалить совсем</button>
      <button class="ns-btn ns-btn-secondary" id="cs-cancel">Отмена</button>
    </div>
  </div>
</div>
<div id="new-session-modal" class="update-modal" style="display:none">
  <div class="ns-modal-inner">
    <h2 class="ns-title">New Session</h2>
    <div class="ns-input-with-action">
      <input id="ns-cwd" type="text" class="ns-input" placeholder="Рабочая папка (по умолчанию ~/)" autocomplete="off" autocapitalize="off" autocorrect="off" />
      <button id="ns-folder-btn" class="ns-folder-btn">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>
      </button>
      <div id="ns-folder-list" class="ns-folder-list" style="display:none"></div>
    </div>
    <div id="ns-resume-hint" class="ns-resume-hint" style="display:none"></div>
    <input id="ns-name" type="text" class="ns-input" placeholder="Название сессии" autocomplete="off" autocapitalize="off" autocorrect="off" />
    <select id="ns-agent" class="ns-input" aria-label="Агент">
      <option value="claude">Claude</option>
      <option value="codex">Codex</option>
      <option value="kimi">Kimi</option>
      <option value="agy">Antigravity</option>
    </select>
    <div class="ns-toggle-row" id="ns-rc-row">
      <span id="ns-rc-label">Remote Control</span>
      <span class="toggle" id="ns-rc-toggle"><span class="toggle-thumb"></span></span>
    </div>
    <div id="ns-error" class="ns-error"></div>
    <div class="ns-actions">
      <button class="ns-btn ns-btn-secondary" id="ns-cancel">Отмена</button>
      <button class="ns-btn ns-btn-primary" id="ns-apply">Создать</button>
    </div>
  </div>
</div>
<div id="update-modal" class="update-modal" style="display:none">
  <div class="update-modal-inner">
    <h2>Доступно обновление</h2>
    <div class="update-versions">текущая <span id="upd-local">…</span> → новая <span id="upd-remote">…</span> <span id="upd-date" class="upd-date"></span></div>
    <div class="update-notes-title">Что нового:</div>
    <ul id="upd-notes" class="update-notes"></ul>
    <div class="update-actions">
      <button id="upd-cancel" class="upd-cancel">Позже</button>
      <button id="upd-apply" class="upd-apply">Обновить сейчас</button>
    </div>
  </div>
</div>
<div class="meta" id="meta">подключение…</div>
<div id="drawer">
  <div class="drawer-head">
    <div class="drawer-title">Menu</div>
    <button id="drawer-close" class="drawer-close">X</button>
  </div>
  <div class="drawer-section" data-section="sessions">
    <div class="drawer-section-head">
      <span>Активные сессии</span>
      <svg class="drawer-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>
    </div>
    <div class="drawer-section-body">
      <button class="new-session-btn" id="new-session-btn">New Session</button>
      <div class="grid" id="grid"></div>
    </div>
  </div>
  <div class="drawer-section" data-section="hidden">
    <div class="drawer-section-head">
      <span>Закрытые сессии</span>
      <svg class="drawer-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>
    </div>
    <div class="drawer-section-body">
      <div id="hidden-list" class="hidden-list"></div>
    </div>
  </div>
  <div class="drawer-section" data-section="settings">
    <div class="drawer-section-head">
      <span>Настройки<span class="drawer-dot" id="settings-dot" style="display:none"></span></span>
      <svg class="drawer-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>
    </div>
    <div class="drawer-section-body">
      <div class="drawer-item" id="settings-notifications">
        <span>Уведомления</span>
        <span class="toggle" id="notif-toggle"><span class="toggle-thumb"></span></span>
      </div>
      <div class="drawer-item" id="settings-updates">
        <span>Обновления<span class="drawer-dot" id="updates-dot" style="display:none"></span></span>
        <span class="drawer-item-state" id="updates-state">…</span>
      </div>
      <div class="drawer-item" id="settings-revive-main" style="display:none">
        <span>Реанимировать CC Dash</span>
        <span class="drawer-item-state" id="revive-state">…</span>
      </div>
    </div>
  </div>
</div>
<div id="drawer-backdrop" class="drawer-backdrop"></div>
<div id="welcome" class="welcome">
  <div class="welcome-inner">
    <div id="welcome-grid" class="welcome-grid"></div>
    <div id="welcome-empty" class="welcome-empty" style="display:none">Нет запущенных claude-процессов</div>
    <div id="archive-block" class="archive-block">
      <button id="archive-toggle" class="archive-toggle">Сессии из Claude.app</button>
      <div id="archive-search-wrap" class="archive-search-wrap">
        <input id="archive-search" class="archive-search" type="search" placeholder="Поиск по названию, папке, тексту, sid…" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" />
      </div>
      <div id="archive-list" class="archive-list"></div>
    </div>
  </div>
</div>
<div id="panels"></div>

<script>
const STATUS_LABELS = {
  thinking: "думает",
  tool: "запускает инструмент",
  waiting: "ждёт ответа",
  attention: "ждёт твоего выбора",
  idle: "на паузе",
  unknown: "?",
};
// Список slash-команд Claude Code для автодополнения в композере.
// Появляется когда пользователь начинает сообщение с "/" и пока не ввёл пробел.
let SLASH_COMMANDS = [
  { name: "/help", desc: "Справка по командам" },
  { name: "/agents", desc: "Управление subagent'ами" },
  { name: "/bash", desc: "Выполнить bash-команду" },
  { name: "/chrome", desc: "Интеграция с Chrome" },
  { name: "/clear", desc: "Очистить контекст" },
  { name: "/compact", desc: "Сжать историю разговора" },
  { name: "/config", desc: "Настройки сессии" },
  { name: "/cost", desc: "Показать стоимость сессии" },
  { name: "/effort", desc: "Уровень усилий (low/medium/high/xhigh/max)" },
  { name: "/exit", desc: "Выйти" },
  { name: "/fast", desc: "Fast-режим (Opus 4.6 ускоренный)" },
  { name: "/feedback", desc: "Отправить фидбек" },
  { name: "/hooks", desc: "Управление хуками" },
  { name: "/init", desc: "Создать CLAUDE.md в проекте" },
  { name: "/login", desc: "Войти в Claude Code" },
  { name: "/loop", desc: "Loop-режим (повторение задачи)" },
  { name: "/mcp", desc: "Управление MCP-серверами" },
  { name: "/memory", desc: "Редактировать память" },
  { name: "/model", desc: "Сменить модель Claude" },
  { name: "/permissions", desc: "Настройка разрешений" },
  { name: "/quit", desc: "Выйти" },
  { name: "/remote-control", desc: "Удалённое управление сессией" },
  { name: "/resume", desc: "Восстановить сессию" },
  { name: "/rewind", desc: "Откатить разговор назад" },
  { name: "/skills", desc: "Список доступных скиллов" },
  { name: "/status", desc: "Статус сессии и окружения" },
  { name: "/ultrareview", desc: "Многоагентный ревью текущей ветки" },
];
// Load custom commands from installed plugins and merge into SLASH_COMMANDS.
fetch("/api/commands")
  .then(r => r.ok ? r.json() : [])
  .then(custom => {
    if (Array.isArray(custom) && custom.length) {
      const existing = new Set(SLASH_COMMANDS.map(c => c.name));
      for (const c of custom) if (!existing.has(c.name)) SLASH_COMMANDS.push(c);
    }
  })
  .catch(() => {});
let sessionsCache = [];
const panels = new Map(); // sid → { el, pollInterval }
const questionSelections = new Map(); // sid → { toolUseId, idx } — выбор пользователем варианта ДО подтверждения
const questionFreeTexts = new Map(); // sid → { toolUseId, value } — введённый текст в free-text input, переживает re-render
// sid → toolUseId — «карточка в процессе подтверждения»: ответ отправили в TUI, jsonl ещё не записал.
// Пока эта пометка стоит, refreshFeedPanel НЕ перерисовывает фид (чтоб не мигать) и поллит чаще.
const questionSubmitting = new Map();
const questionFastPollTimers = new Map(); // sid → setInterval id (быстрый поллинг во время submitting)

function applyQuestionSelection(p, sid) {
  const sel = questionSelections.get(sid);
  const freeTxt = questionFreeTexts.get(sid);
  const cards = p.el.querySelectorAll(".q-card[data-tool-use-id]");
  // Запомним был ли фокус на free-text input ДО возможного перерендера (чтобы вернуть после)
  const activeIsFreeInput = document.activeElement?.classList?.contains("q-free-input");
  for (const card of cards) {
    const buttons = card.querySelectorAll("button.q-opt");
    buttons.forEach(b => b.classList.remove("selected"));
    let selectedBtn = null;
    if (sel && card.dataset.toolUseId === sel.toolUseId) {
      selectedBtn = card.querySelector('button.q-opt[data-idx="' + sel.idx + '"]');
      if (selectedBtn) selectedBtn.classList.add("selected");
    }
    if (freeTxt && card.dataset.toolUseId === freeTxt.toolUseId) {
      const input = card.querySelector("button.q-opt.free-text .q-free-input");
      if (input && input.value !== freeTxt.value) {
        input.value = freeTxt.value;
      }
    }
    if (selectedBtn && activeIsFreeInput) {
      const input = selectedBtn.querySelector(".q-free-input");
      if (input && document.activeElement !== input) {
        input.focus();
        try {
          const len = input.value.length;
          input.setSelectionRange(len, len);
        } catch {}
      }
    }
    // Multi-tab: активируем «Далее» когда есть выбор в этой карточке
    const nextBtn = card.querySelector(".q-next-tab");
    if (nextBtn) {
      const cardHasSelection = sel && card.dataset.toolUseId === sel.toolUseId;
      nextBtn.disabled = !cardHasSelection;
    }
  }
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
}

// Minimal markdown rendering: code blocks (\`\`\`...\`\`\`), inline code, bold, italic, links (markdown + auto), headings, lists.
function renderMd(text) {
  // 1. Extract fenced code blocks first (so their content isn't touched by other rules)
  const codeBlocks = [];
  text = text.replace(/\`\`\`(\\w*)\\n([\\s\\S]*?)\`\`\`/g, (_, lang, code) => {
    codeBlocks.push(code);
    return "\\x00CB" + (codeBlocks.length - 1) + "\\x00";
  });
  // 2. Escape HTML
  text = escapeHtml(text);
  // 3. Extract inline code as placeholders so URL auto-link doesn't touch URLs inside backticks
  const inlineCodes = [];
  text = text.replace(/\`([^\`\\n]+)\`/g, (_, code) => {
    inlineCodes.push(code);
    return "\\x00IC" + (inlineCodes.length - 1) + "\\x00";
  });
  // 4. Extract markdown links [text](url) as placeholders too (so bare-URL pass doesn't double-process them)
  const linkCopyIcon = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';
  const mdLinks = [];
  // URL внутри md-link () может содержать пробелы — Claude часто отдаёт локальные пути
  // с пробелами без URL-encoding. Раньше regex останавливался на первом пробеле, путь
  // получался обрезанный, backend возвращал 404. Теперь только закрывающая скобка закрывает URL.
  text = text.replace(/\\[([^\\]]+)\\]\\(([^)]+)\\)/g, (_, label, url) => {
    mdLinks.push({ label, url });
    return "\\x00ML" + (mdLinks.length - 1) + "\\x00";
  });
  // 5. Bold, italic FIRST (so URL inside **...** gets unwrapped to <b>URL</b> before auto-link)
  text = text.replace(/\\*\\*([^*\\n]+)\\*\\*/g, '<b>$1</b>');
  text = text.replace(/(^|[\\s(])\\*([^*\\n]+)\\*(?=[\\s.,!?)]|$)/g, '$1<i>$2</i>');
  // folderBtnIcon используется и в 6b (auto-link computer:///), и в 7 (inline code), и в 8 (md-link).
  const folderBtnIcon = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>';
  // 6. Auto-link bare URLs (http/https). After bold, URLs inside <b> are preceded by '>' which we match.
  text = text.replace(/(^|[\\s>(])(https?:\\/\\/[^\\s<>"')]+)/g, (_, prefix, url) => {
    return prefix + '<a href="' + url + '" target="_blank" rel="noopener">' + url + '</a><button class="link-copy" data-copy="' + encodeURIComponent(url) + '">' + linkCopyIcon + '</button>';
  });
  // 6a. Auto-link uploaded files. Без target (открывается в том же окне PWA — cookie передаётся
  // и iOS сам предложит preview/share через Quick Look).
  text = text.replace(/@?(\\/tmp\\/cc-dashboard\\/[A-Za-z0-9._-]+)/g, (_, fullPath) => {
    const fname = fullPath.split("/").pop();
    return '<a href="/api/file/' + encodeURIComponent(fname) + '" class="file-link">📎 ' + fname + '</a>';
  });
  // 6b. Auto-link для computer:///... и file:///... — URI-схемы указывающие на локальный путь.
  // computer:// — GNOME/Nautilus-схема, macOS её не понимает, но Claude часто её выдаёт.
  // file:// — стандартная. Обе распаковываем в POSIX-путь и рядом добавляем «открыть в Finder».
  // safety: путь должен быть под /Users/ или /tmp/, иначе просто как обычный URL.
  text = text.replace(/(^|[\\s>(])((?:computer|file):\\/\\/\\/[^\\s<>"')]+)/g, (_, prefix, url) => {
    let decoded = url;
    try { decoded = decodeURIComponent(url); } catch {}
    const m = decoded.match(/^(?:computer|file):\\/\\/\\/(.*)$/);
    const abs = m ? ('/' + m[1]) : null;
    const isLocal = abs && /^(\\/Users\\/|\\/tmp\\/)/.test(abs);
    const linkHtml = '<a href="' + url + '" target="_blank" rel="noopener">' + url + '</a>';
    const copyBtn = '<button class="link-copy" data-copy="' + encodeURIComponent(url) + '">' + linkCopyIcon + '</button>';
    if (isLocal) {
      return prefix + linkHtml + copyBtn + '<button class="folder-open-btn" data-path="' + encodeURIComponent(abs) + '">' + folderBtnIcon + '</button>';
    }
    return prefix + linkHtml + copyBtn;
  });
  // 7. Restore inline code placeholders. Если содержимое выглядит как путь под $HOME (~/... или /Users/...)
  //    или /tmp/cc-dashboard/... — добавляем рядом кнопку «открыть в Finder».
  //    folderBtnIcon поднят выше — см. перед блоком 6.
  text = text.replace(/\\x00IC(\\d+)\\x00/g, (_, i) => {
    const code = inlineCodes[+i];
    // Путь под $HOME / /tmp — пробелы и юникод разрешены (содержимое уже зажато backtick'ами)
    const isPath = /^(~\\/|\\/Users\\/|\\/tmp\\/)[^'"]+$/.test(code);
    // Bare-имя файла с расширением (без пути) — будем искать через Spotlight при клике; \\p{L}/\\p{N} для кириллицы и др.
    const isBareFile = !isPath && /^[\\p{L}\\p{N}_.\\-]+\\.(zip|tar|gz|bz2|7z|rar|bat|cmd|sh|py|ts|tsx|js|jsx|json|yaml|yml|toml|txt|md|csv|xlsx|xls|docx|doc|pdf|png|jpg|jpeg|gif|webp|webm|mp4|mp3|wav|app|dmg|pkg|exe|html|css)$/iu.test(code);
    const codeHtml = '<code class="inline-code">' + escapeHtml(code) + '</code>';
    if (isPath) {
      return codeHtml + '<button class="folder-open-btn" data-path="' + encodeURIComponent(code) + '">' + folderBtnIcon + '</button>';
    }
    if (isBareFile) {
      return codeHtml + '<button class="folder-open-btn find" data-find="' + encodeURIComponent(code) + '">' + folderBtnIcon + '</button>';
    }
    return codeHtml;
  });
  // 8. Restore markdown link placeholders. Если URL — локальный путь (~/, /Users/, /tmp/),
  // либо URI-схема computer:///... / file:///... указывающая на локальный путь —
  // рядом с кнопкой копирования добавляем «открыть в Finder».
  text = text.replace(/\\x00ML(\\d+)\\x00/g, (_, i) => {
    const ml = mdLinks[+i];
    // ml.url может быть URL-encoded (пробелы = %20). Декодируем для проверки и data-path.
    let decodedUrl = ml.url;
    try { decodedUrl = decodeURIComponent(ml.url); } catch {}
    // Определяем local path — либо прямой POSIX, либо распакованный из computer:///file:///
    // (тип не аннотируем — этот блок внутри клиентского JS, браузер TS-синтаксис не поймёт).
    let localPath = null;
    if (/^(~\\/|\\/Users\\/|\\/tmp\\/)/.test(decodedUrl)) {
      localPath = decodedUrl;
    } else {
      const m2 = decodedUrl.match(/^(?:computer|file):\\/\\/\\/(.*)$/);
      if (m2) {
        const abs = '/' + m2[1];
        if (/^(\\/Users\\/|\\/tmp\\/)/.test(abs)) localPath = abs;
      }
    }
    const linkHtml = '<a href="' + ml.url + '" target="_blank" rel="noopener">' + ml.label + '</a>';
    const copyBtn = '<button class="link-copy" data-copy="' + encodeURIComponent(ml.url) + '">' + linkCopyIcon + '</button>';
    if (localPath) {
      return linkHtml + copyBtn + '<button class="folder-open-btn" data-path="' + encodeURIComponent(localPath) + '">' + folderBtnIcon + '</button>';
    }
    return linkHtml + copyBtn;
  });
  // 4. Headings
  text = text.replace(/^### (.+)$/gm, '<h3>$1</h3>');
  text = text.replace(/^## (.+)$/gm, '<h2>$1</h2>');
  text = text.replace(/^# (.+)$/gm, '<h1>$1</h1>');
  // 5. Lists (basic — wrap consecutive li lines)
  text = text.replace(/(?:^- (.+)$\\n?)+/gm, m => {
    const items = m.trim().split(/\\n/).map(l => l.replace(/^- /, '')).map(s => '<li>' + s + '</li>').join('');
    return '<ul>' + items + '</ul>';
  });
  text = text.replace(/(?:^\\d+\\. (.+)$\\n?)+/gm, m => {
    const items = m.trim().split(/\\n/).map(l => l.replace(/^\\d+\\. /, '')).map(s => '<li>' + s + '</li>').join('');
    return '<ol>' + items + '</ol>';
  });
  // 6. Restore code blocks (with copy button). Если блок выглядит как запуск shell-команды
  // (первая строка начинается с "! " — синтаксис Claude Code для exec), визуально
  // выделяем — чтобы пользователь не пропускал «запустишь это сам через bash» предложения.
  text = text.replace(/\\x00CB(\\d+)\\x00/g, (_, i) => {
    const code = codeBlocks[+i];
    const escaped = escapeHtml(code);
    const enc = encodeURIComponent(code);
    const isAction = /^!\\s/.test(code);
    const wrapClass = isAction ? "code-wrap action" : "code-wrap";
    const blockClass = isAction ? "code-block action" : "code-block";
    const copyIcon = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';
    const actionLabel = isAction ? '<div class="action-label">⚡ запусти через ! у себя</div>' : '';
    // Если в fenced-блоке одна строка и она похожа на путь — добавим кнопку «открыть в Finder» рядом
    const trimmed = code.trim();
    const isSingleLinePath = !trimmed.includes("\\n") && /^(~\\/|\\/Users\\/|\\/tmp\\/)[^'"]+$/.test(trimmed);
    const folderBtnIcon = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>';
    const folderBtn = isSingleLinePath ? '<button class="folder-open-btn" data-path="' + encodeURIComponent(trimmed) + '">' + folderBtnIcon + '</button>' : '';
    return '<div class="' + wrapClass + '">' + actionLabel + '<button class="copy-btn" data-copy="' + enc + '">' + copyIcon + '</button>' + folderBtn + '<pre class="' + blockClass + '"><code>' + escaped + '</code></pre></div>';
  });
  return text;
}

function findSession(sid) { return sessionsCache.find(s => s.sessionId === sid); }

function buildCardsHTML(sessions) {
  // SVG-иконки в стилистике X (feather-style, monochrome, currentColor stroke)
  const moonSvg = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>';
  return sessions.map(s => {
    const isDead = s.pid < 0 && !s.sessionId.startsWith('pid-') && !s.isSelf;
    // Мёртвые сессии — БЕЗ бейджа «спит», кнопка «Разбудить» под карточкой достаточно
    // говорит о состоянии. Раньше badge добавлял отдельную строку в высоту карточки
    // (карточка становилась в 2 раза выше в welcome-grid) — визуально громоздко.
    // Визуально отличаем через CSS opacity на .card.dead ниже.
    const badge = s.isDesktop && !isDead ? '<span class="badge">desktop</span>' : '';
    const pidLabel = '';
    const head = s.title
      ? \`<div class="title">\${escapeHtml(s.title)}\${s.hasOpenQuestion ? '<span class="q-badge">?</span>' : ''}</div>\${badge ? \`<div class="cwd">\${badge}</div>\` : ''}\`
      : \`<div class="cwd big">\${escapeHtml(s.cwdLabel)}\${s.hasOpenQuestion ? '<span class="q-badge">?</span>' : ''}\${badge}</div>\`;
    const classes = [s.status, s.isSelf ? 'self' : '', panels.has(s.sessionId) ? 'open' : '', isDead ? 'dead' : '', s.hasOpenQuestion ? 'has-question' : ''].filter(Boolean).join(' ');
    const qBadge = s.hasOpenQuestion ? '<span class="q-badge">?</span>' : '';
    // Resume-кнопка = «Разбудить» для мёртвых сессий (в т.ч. главной — если main упала после
    // ребута, юзер должен её тоже поднять). data-title передаёт название чтобы после resume
    // автоматом /rename. Механически всегда идёт через тот же /api/restore.
    const resumeBtn = isDead ? \`<button class="resume-btn" data-sid="\${s.sessionId}" data-cwd="\${escapeHtml(s.cwd)}" data-title="\${escapeHtml(s.title || '')}">Разбудить</button>\` : '';
    // Sleep-кнопка (полумесяц) — только для активных non-main сессий.
    // Убивает процесс claude и iTerm-таб, jsonl сохраняется, карточка остаётся с бейджем «спит».
    const sleepBtn = (!isDead && !s.isMain) ? \`<button class="sleep-btn" data-sid="\${s.sessionId}" title="Усыпить — освободить память, сохранить историю">\${moonSvg}</button>\` : '';
    const hideBtn = s.isMain ? \`<span class="main-pin"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="5" r="3"/><line x1="12" y1="22" x2="12" y2="8"/><path d="M5 12H2a10 10 0 0 0 20 0h-3"/></svg></span>\` : \`<button class="hide-btn" data-sid="\${s.sessionId}" data-cwd="\${escapeHtml(s.cwd)}" data-dead="\${isDead ? '1' : '0'}">X</button>\`;
    // Для мёртвых сессий не показываем строку статуса «на паузе/idle» + timestamp —
    // они и так мёртвые, кнопка «Разбудить» это скажет. Убираем лишнюю строку чтобы
    // карточка в welcome-grid оставалась компактной.
    const statusRow = isDead ? '' : \`
        <div class="row">
          <span class="status \${s.status}">\${STATUS_LABELS[s.status] ?? s.status}</span>
          <span>\${s.lastActivityRel === '—' ? '' : s.lastActivityRel + ' назад'}\${pidLabel ? ' · ' + pidLabel : ''}</span>
        </div>\`;
    return \`
      <div class="card \${classes}" data-sid="\${s.sessionId}">
        \${head}
        \${statusRow}
        \${resumeBtn}\${sleepBtn}\${hideBtn}
      </div>
    \`;
  }).join("");
}

function wireCards(container) {
  for (const el of container.querySelectorAll(".card")) {
    el.addEventListener("click", (e) => {
      // Игнорировать клики по кнопкам-действиям (Resume/Разбудить, Sleep, Hide, main-pin, вложенные svg).
      if (e.target.closest(".resume-btn, .hide-btn, .sleep-btn, .main-pin")) return;
      onCardClick(el.dataset.sid);
    });
  }
  for (const btn of container.querySelectorAll(".hide-btn")) {
    btn.addEventListener("click", async (e) => {
      e.stopPropagation();
      openCloseSessionModal(btn.dataset.sid, btn.dataset.cwd, btn.dataset.dead === "1");
    });
  }
  for (const btn of container.querySelectorAll(".sleep-btn")) {
    btn.addEventListener("click", async (e) => {
      e.stopPropagation();
      btn.disabled = true;
      const sid = btn.dataset.sid;
      try {
        const res = await fetch("/api/session/" + sid + "/close", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ mode: "sleep" }),
        });
        const data = await res.json();
        if (!res.ok || data.error) {
          alert("Не удалось усыпить: " + (data.error || res.status));
          btn.disabled = false;
        }
        // Snapshot через 2 сек подтянет мёртвое состояние — карточка перерисуется с бейджем «спит» и кнопкой «Разбудить».
      } catch (e2) {
        alert("Сетевая ошибка: " + e2);
        btn.disabled = false;
      }
    });
  }
  for (const btn of container.querySelectorAll(".resume-btn")) {
    btn.addEventListener("click", async (e) => {
      e.stopPropagation();
      btn.disabled = true;
      btn.textContent = "Открываю…";
      try {
        const res = await fetch("/api/restore", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ sessionId: btn.dataset.sid, cwd: btn.dataset.cwd, title: btn.dataset.title || "" }),
        });
        const data = await res.json();
        if (!res.ok || data.error) {
          btn.textContent = "Ошибка";
          alert("Не удалось разбудить: " + (data.error || "?"));
        } else {
          btn.textContent = "Запущено";
        }
      } catch (e2) {
        btn.textContent = "Ошибка";
        alert("Сетевая ошибка: " + e2);
      } finally {
        setTimeout(() => { btn.disabled = false; btn.textContent = "Разбудить"; }, 5000);
      }
    });
  }
}

function render(sessions) {
  sessionsCache = sessions;
  document.getElementById("meta").textContent =
    sessions.length + " сессий • обновлено " + new Date().toLocaleTimeString();
  const statusOrder = { thinking: 0, tool: 1, waiting: 2, idle: 3, unknown: 4 };
  sessions.sort((a, b) => {
    // Main session всегда первая
    if (a.isMain && !b.isMain) return -1;
    if (!a.isMain && b.isMain) return 1;
    const aDead = a.pid < 0 && !a.sessionId.startsWith('pid-') && !a.isSelf;
    const bDead = b.pid < 0 && !b.sessionId.startsWith('pid-') && !b.isSelf;
    if (aDead && !bDead) return 1;
    if (!aDead && bDead) return -1;
    const sa = statusOrder[a.status] ?? 5;
    const sb = statusOrder[b.status] ?? 5;
    if (sa !== sb) return sa - sb;
    // В пределах одного статуса — по времени последней активности (свежие выше)
    const ta = a.lastActivity ? new Date(a.lastActivity).getTime() : 0;
    const tb = b.lastActivity ? new Date(b.lastActivity).getTime() : 0;
    if (ta !== tb) return tb - ta;
    return a.sessionId.localeCompare(b.sessionId);
  });
  const grid = document.getElementById("grid");
  const welcomeGrid = document.getElementById("welcome-grid");
  const welcomeEmpty = document.getElementById("welcome-empty");
  const newCardHTML = '<div class="card new-session-card" id="welcome-new-session"><span>New Session</span></div>';
  if (sessions.length === 0) {
    grid.innerHTML = '<div class="empty">Нет запущенных claude-процессов</div>';
    welcomeGrid.innerHTML = newCardHTML;
    welcomeEmpty.style.display = 'none';
  } else {
    const html = buildCardsHTML(sessions);
    grid.innerHTML = html;
    welcomeGrid.innerHTML = newCardHTML + html;
    welcomeEmpty.style.display = 'none';
    wireCards(grid);
    wireCards(welcomeGrid);
  }
  const wnsCard = document.getElementById("welcome-new-session");
  if (wnsCard) wnsCard.addEventListener("click", () => document.getElementById("new-session-btn").click());
  // Refresh open panel headers (status may have changed)
  for (const sid of panels.keys()) updatePanelHeader(sid);
}

const isMobile = () => window.matchMedia("(max-width: 768px)").matches;

function openDrawer() {
  document.getElementById("drawer").classList.add("open");
  document.getElementById("drawer-backdrop").classList.add("open");
  refreshReviveMain();
}
function closeDrawer() {
  document.getElementById("drawer").classList.remove("open");
  document.getElementById("drawer-backdrop").classList.remove("open");
  // Сворачиваем все секции drawer'а, чтобы при следующем открытии всё было собрано.
  document.querySelectorAll(".drawer-section.open").forEach(s => s.classList.remove("open"));
  document.querySelectorAll(".drawer-sub.open").forEach(s => s.classList.remove("open"));
}
function updateWelcome() {
  const welcome = document.getElementById("welcome");
  if (panels.size === 0) welcome.classList.add("show");
  else welcome.classList.remove("show");
}

function onCardClick(sid) {
  if (isMobile()) closeDrawer();
  if (panels.has(sid)) {
    panels.get(sid).el.scrollIntoView({ behavior: "smooth", inline: "start", block: "nearest" });
    return;
  }
  // On mobile: keep only one panel open at a time
  if (isMobile()) {
    for (const otherSid of Array.from(panels.keys())) {
      if (otherSid !== sid) closePanel(otherSid);
    }
  }
  openPanel(sid);
}

// Клик по логотипу — закрыть всё и полностью перезагрузить страницу (заодно сброс состояния).
document.getElementById("logo-home").addEventListener("click", () => {
  location.href = "/";
});

document.getElementById("menu-btn").addEventListener("click", openDrawer);
document.getElementById("drawer-close").addEventListener("click", closeDrawer);
document.getElementById("drawer-backdrop").addEventListener("click", closeDrawer);

// Accordion: тап по заголовку секции → toggle открытия
document.querySelectorAll(".drawer-section-head").forEach(head => {
  head.addEventListener("click", () => head.parentElement.classList.toggle("open"));
});

// Пункты «Настройки» → проксируем на старые обработчики push-btn / update-btn
document.getElementById("settings-notifications").addEventListener("click", () => {
  document.getElementById("push-btn").click();
});
document.getElementById("settings-updates").addEventListener("click", () => {
  document.getElementById("update-btn").click();
});

// Реанимировать CC Dash — эквивалент .command-файла на Desktop, но через дашборд.
// Показываем пункт только если backend знает про mainSessionSid; текст статуса
// (жива/не жива/каким терминалом) — обновляется при каждом открытии drawer.
async function refreshReviveMain() {
  const item = document.getElementById("settings-revive-main");
  const state = document.getElementById("revive-state");
  if (!item || !state) return;
  try {
    const r = await fetch("/api/main-session/revive");
    if (r.status === 404) { item.style.display = "none"; return; }
    const data = await r.json();
    if (!data.ok) { item.style.display = "none"; return; }
    item.style.display = "";
    state.textContent = data.alive ? "жива (" + (data.term || "?") + ")" : "мертва → нажми";
    state.style.color = data.alive ? "#3fb950" : "#d29922";
  } catch { item.style.display = "none"; }
}
// Защита от null: если старый HTML из SW-кэша ещё не обновился, элемента может не быть.
// Без ?. и проверки — TypeError валит весь скрипт и всё UI перестаёт работать.
document.getElementById("settings-revive-main")?.addEventListener("click", async () => {
  const state = document.getElementById("revive-state");
  if (!state) return;
  state.textContent = "запускаю…";
  state.style.color = "#58a6ff";
  try {
    const r = await fetch("/api/main-session/revive", { method: "POST" });
    const data = await r.json();
    if (r.status === 409) {
      state.textContent = "уже жива";
      state.style.color = "#3fb950";
      return;
    }
    if (!r.ok || data.error) {
      state.textContent = "ошибка";
      state.style.color = "#f85149";
      alert("Не получилось реанимировать CC Dash: " + (data.error || data.message || r.status));
      return;
    }
    state.textContent = "запущена ✓";
    state.style.color = "#3fb950";
    // Через 10 сек обновим статус — к этому моменту процесс должен появиться в pgrep
    setTimeout(refreshReviveMain, 10000);
  } catch (e) {
    state.textContent = "ошибка сети";
    state.style.color = "#f85149";
  }
});

// Скрытые сессии
async function refreshHiddenList() {
  try {
    const res = await fetch("/api/hidden-sessions");
    const list = await res.json();
    const cnt = document.getElementById("hidden-count");
    if (cnt) cnt.textContent = list.length;
    const container = document.getElementById("hidden-list");
    if (list.length === 0) {
      container.innerHTML = '<div class="hidden-list-empty">Пусто</div>';
    } else {
      container.innerHTML = list.map(item => {
        // title приоритетнее; если пусто — preview первого user-сообщения (для
        // безымянных Claude.app-чатов); если и preview нет — cwd basename + sid
        // (чтобы хоть как-то отличить одну строку от другой).
        let label;
        if (item.title) {
          label = escapeHtml(item.title);
        } else if (item.preview) {
          label = '<em style="color:#8b949e">' + escapeHtml(item.preview.slice(0, 50)) + (item.preview.length > 50 ? '…' : '') + '</em>';
        } else {
          const cwdBase = item.cwd ? escapeHtml(item.cwd.split("/").pop() || "?") : "?";
          label = cwdBase + ' · <span style="color:#6e7681">' + item.sid.slice(0,8) + '</span>';
        }
        return '<div class="hidden-list-item">' +
          '<span class="sid">' + label + '</span>' +
          '<button data-sid="' + item.sid + '" data-cwd="' + escapeHtml(item.cwd || "") + '">Восстановить</button>' +
          '</div>';
      }).join("");
      container.querySelectorAll("button").forEach(b => {
        b.addEventListener("click", async () => {
          b.disabled = true; b.textContent = "Запускаю…";
          try {
            const res = await fetch("/api/session/" + b.dataset.sid + "/unhide", {
              method: "POST", headers: {"content-type":"application/json"},
              body: JSON.stringify({ restore: !!b.dataset.cwd }),
            });
            if (!res.ok) {
              const d = await res.json().catch(() => ({}));
              alert("Ошибка: " + (d.error || res.status));
              b.disabled = false; b.textContent = "Восстановить";
              return;
            }
            refreshHiddenList();
          } catch (e) { alert("Сеть: " + e.message); b.disabled = false; b.textContent = "Восстановить"; }
        });
      });
    }
  } catch {}
}
// Загружаем список при каждом раскрытии секции «Закрытые сессии»
document.querySelector('.drawer-section[data-section="hidden"] .drawer-section-head').addEventListener("click", refreshHiddenList);
// Также периодически обновляем счётчик
setInterval(refreshHiddenList, 30000);
refreshHiddenList();

// Тема: тумблер с иконкой солнца (слева, светлая) / луны (справа, тёмная).
// localStorage("theme") = "light" | "dark" (по умолчанию dark).
// Дополнительно: кнопка-переключатель в topbar справа. Иконка показывает то на что
// переключит клик (сейчас светлая → луна = переключить на тёмную; тёмная → солнце).
function applyTheme(theme) {
  document.body.classList.toggle("theme-light", theme === "light");
  const sun = document.getElementById("topbar-theme-sun");
  const moon = document.getElementById("topbar-theme-moon");
  if (sun && moon) {
    sun.style.display = theme === "dark" ? "block" : "none";
    moon.style.display = theme === "light" ? "block" : "none";
  }
}
const savedTheme = localStorage.getItem("theme") || "dark";
applyTheme(savedTheme);
function toggleTheme() {
  const cur = localStorage.getItem("theme") || "dark";
  const next = cur === "dark" ? "light" : "dark";
  localStorage.setItem("theme", next);
  applyTheme(next);
}
document.getElementById("topbar-theme-btn").addEventListener("click", toggleTheme);
// === Rename session modal (клик по названию чата) ===
const rnModal = document.getElementById("rename-modal");
const rnName = document.getElementById("rn-name");
const rnError = document.getElementById("rn-error");
const rnApply = document.getElementById("rn-apply");
let rnCurrentSid = "";
function openRenameModal(sid) {
  const s = findSession(sid);
  if (!s) return;
  rnCurrentSid = sid;
  rnName.value = s.title || "";
  rnError.textContent = "";
  rnApply.disabled = false;
  rnApply.textContent = "Переименовать";
  rnModal.style.display = "flex";
  setTimeout(() => { rnName.focus(); rnName.select(); }, 50);
}
document.getElementById("rn-cancel").addEventListener("click", () => rnModal.style.display = "none");
rnModal.addEventListener("click", (e) => { if (e.target === rnModal) rnModal.style.display = "none"; });
rnName.addEventListener("keydown", (e) => { if (e.key === "Enter") rnApply.click(); });
rnApply.addEventListener("click", async () => {
  const newName = rnName.value.trim();
  if (!newName) { rnError.textContent = "Введите название"; return; }
  rnApply.disabled = true;
  rnApply.textContent = "Применяю…";
  rnError.textContent = "";
  try {
    const res = await fetch("/api/session/" + rnCurrentSid + "/send", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "/rename " + newName }),
    });
    const data = await res.json();
    if (!res.ok || data.terminal === "none") {
      rnError.textContent = data.error || "Не удалось отправить";
      rnApply.disabled = false;
      rnApply.textContent = "Переименовать";
    } else {
      rnApply.textContent = "✓ Готово";
      setTimeout(() => { rnModal.style.display = "none"; }, 500);
    }
  } catch (e) {
    rnError.textContent = "Сеть: " + e.message;
    rnApply.disabled = false;
    rnApply.textContent = "Переименовать";
  }
});

// === Close session modal (× на карточке) ===
const csModal = document.getElementById("close-session-modal");
const csText = document.getElementById("cs-text");
const csHide = document.getElementById("cs-hide");
const csDelete = document.getElementById("cs-delete");
const csError = document.getElementById("cs-error");
let csCurrent = { sid: "", cwd: "", isDead: false };
function openCloseSessionModal(sid, cwd, isDead) {
  csCurrent = { sid, cwd, isDead };
  csError.textContent = "";
  csHide.disabled = false; csDelete.disabled = false;
  csHide.textContent = "Перенести в закрытые";
  csDelete.textContent = "Удалить совсем";
  if (isDead) {
    csText.textContent = "Сессия уже закрыта. Удалить её совсем или просто скрыть из списка?";
    csHide.textContent = "Скрыть из списка";
  } else {
    csText.textContent = "Терминал закроется. «В закрытые» — можно будет восстановить. «Удалить» — необратимо (jsonl удалится).";
  }
  csModal.style.display = "flex";
}
csHide.addEventListener("click", async () => {
  csHide.disabled = true; csDelete.disabled = true;
  csHide.textContent = "Закрываю…";
  try {
    const res = await fetch("/api/session/" + csCurrent.sid + "/close", {
      method: "POST", headers: {"content-type":"application/json"},
      body: JSON.stringify({ mode: "hide" }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Ошибка");
    csModal.style.display = "none";
  } catch (e) { csError.textContent = e.message; csHide.disabled = false; csDelete.disabled = false; csHide.textContent = "Перенести в закрытые"; }
});
csDelete.addEventListener("click", async () => {
  if (!confirm("Точно удалить безвозвратно? jsonl с историей будет удалён.")) return;
  csHide.disabled = true; csDelete.disabled = true;
  csDelete.textContent = "Удаляю…";
  try {
    const res = await fetch("/api/session/" + csCurrent.sid + "/close", {
      method: "POST", headers: {"content-type":"application/json"},
      body: JSON.stringify({ mode: "delete" }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Ошибка");
    csModal.style.display = "none";
  } catch (e) { csError.textContent = e.message; csHide.disabled = false; csDelete.disabled = false; csDelete.textContent = "Удалить совсем"; }
});
document.getElementById("cs-cancel").addEventListener("click", () => csModal.style.display = "none");
csModal.addEventListener("click", (e) => { if (e.target === csModal) csModal.style.display = "none"; });

// === New session modal ===
const newSessionBtn = document.getElementById("new-session-btn");
const nsModal = document.getElementById("new-session-modal");
const nsName = document.getElementById("ns-name");
const nsCwd = document.getElementById("ns-cwd");
const nsAgent = document.getElementById("ns-agent");
const nsRcToggle = document.getElementById("ns-rc-toggle");
const nsError = document.getElementById("ns-error");
const nsApply = document.getElementById("ns-apply");
const nsResumeHint = document.getElementById("ns-resume-hint");
const nsRcRow = document.getElementById("ns-rc-row");
const nsRcLabel = document.getElementById("ns-rc-label");
let nsResumeState = null; // null = новая | {sid, title, hasLivePid}
let nsCheckSequence = 0;
function nsReset() {
  nsCheckSequence++;
  nsName.value = "";
  nsCwd.value = "";
  nsAgent.value = "claude";
  nsRcLabel.textContent = "Remote Control";
  // Remote Control теперь включён по умолчанию и не отключаем — без него дашборд не может
  // ни читать сообщения, ни писать в сессию, и весь смысл инструмента теряется.
  nsRcToggle.classList.add("on");
  nsRcToggle.classList.add("locked");
  nsRcRow.style.pointerEvents = "none";
  nsError.textContent = "";
  nsApply.disabled = false;
  nsApply.textContent = "Создать";
  nsResumeHint.style.display = "none";
  nsName.classList.remove("locked");
  nsName.readOnly = false;
  nsResumeState = null;
}
async function nsCheckExisting() {
  const checkSequence = ++nsCheckSequence;
  const cwd = nsCwd.value.trim();
  if (!cwd || nsAgent.value !== "claude") {
    nsResumeHint.style.display = "none";
    nsName.classList.remove("locked"); nsName.readOnly = false;
    // Remote Control остаётся включённым и locked — он обязателен для всех сессий, не разлочиваем.
    nsApply.textContent = "Создать";
    nsApply.disabled = false;
    nsResumeState = null;
    return;
  }
  try {
    const res = await fetch("/api/check-existing?cwd=" + encodeURIComponent(cwd));
    const info = await res.json();
    if (checkSequence !== nsCheckSequence) return;
    if (!info.exists) {
      nsResumeHint.style.display = "none";
      nsName.classList.remove("locked"); nsName.readOnly = false;
      // Remote Control остаётся включённым и locked — он обязателен для всех сессий, не разлочиваем.
      nsApply.textContent = "Создать";
      nsApply.disabled = false;
      nsResumeState = null;
      return;
    }
    nsResumeState = info;
    if (info.hasLivePid) {
      // Уже открыта в Terminal
      nsResumeHint.className = "ns-resume-hint warn";
      nsResumeHint.textContent = "⚠ В этой папке уже запущена терминальная сессия (sid " + info.sid.slice(0,8) + "). Открой её карточку — дублировать нельзя.";
      nsResumeHint.style.display = "block";
      nsApply.disabled = true;
      nsApply.textContent = "Создать";
    } else {
      nsResumeHint.className = "ns-resume-hint";
      const titleText = info.title || ("сессия " + info.sid.slice(0, 8));
      nsResumeHint.textContent = "↩ Будет восстановлена существующая сессия «" + titleText + "». Имя сохранится, Remote Control включится автоматически.";
      nsResumeHint.style.display = "block";
      nsName.value = titleText;
      nsName.classList.add("locked"); nsName.readOnly = true;
      nsRcToggle.classList.add("on");
      nsRcToggle.classList.add("locked"); nsRcRow.style.pointerEvents = "none";
      nsApply.textContent = "Восстановить";
      nsApply.disabled = false;
    }
  } catch {}
}
let nsCheckTimer = null;
nsAgent.addEventListener("change", () => {
  nsRcLabel.textContent = nsAgent.value === "claude" ? "Remote Control" : "Управление через CC Dash";
  if (nsName.readOnly) nsName.value = "";
  nsCheckExisting();
});
nsCwd.addEventListener("input", () => {
  clearTimeout(nsCheckTimer);
  nsCheckTimer = setTimeout(nsCheckExisting, 400);
});
newSessionBtn.addEventListener("click", () => {
  nsReset();
  nsModal.style.display = "flex";
  // Сначала фокус на папку — она определяет дальнейший флоу
  setTimeout(() => nsCwd.focus(), 50);
});
document.getElementById("ns-cancel").addEventListener("click", () => nsModal.style.display = "none");
nsModal.addEventListener("click", (e) => { if (e.target === nsModal) nsModal.style.display = "none"; });
document.getElementById("ns-rc-row").addEventListener("click", () => nsRcToggle.classList.toggle("on"));

// Folder picker: при клике показываем выпадающий список из cwd живых сессий + стандартные.
const nsFolderList = document.getElementById("ns-folder-list");
// Fallback-список: только recent папки из ТВОИХ собственных сессий, никакого хардкода чужих путей.
function buildFolderList() {
  const fromSessions = [...new Set((sessionsCache || []).map(s => s.cwd).filter(Boolean))];
  if (fromSessions.length === 0) {
    nsFolderList.innerHTML = '<div class="ns-folder-item" style="opacity:0.6; cursor:default">Недавних папок нет — введи путь вручную</div>';
    return;
  }
  nsFolderList.innerHTML = fromSessions.map(p => '<div class="ns-folder-item" data-path="' + escapeHtml(p) + '">' + escapeHtml(p) + '</div>').join("");
  nsFolderList.querySelectorAll(".ns-folder-item[data-path]").forEach(el => {
    el.addEventListener("click", () => {
      nsCwd.value = el.dataset.path;
      nsFolderList.style.display = "none";
    });
  });
}
// Кнопка папки — пробуем нативный Finder picker (через AppleScript на сервере).
// Если не получилось (timeout, fail) — показываем fallback-dropdown с recent папками.
document.getElementById("ns-folder-btn").addEventListener("click", async (e) => {
  e.stopPropagation();
  const btn = document.getElementById("ns-folder-btn");
  const origHTML = btn.innerHTML;
  btn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="9"/></svg>';
  btn.style.pointerEvents = "none";
  try {
    const r = await fetch("/api/pick-folder", { method: "POST" });
    const d = await r.json();
    if (d.path) {
      nsCwd.value = d.path;
      nsFolderList.style.display = "none";
    } else if (d.cancelled) {
      // пользователь нажал Cancel в Finder — ничего не делаем
    } else if (d.error) {
      // picker не сработал — показываем fallback dropdown
      buildFolderList();
      nsFolderList.style.display = "block";
    }
  } catch {
    buildFolderList();
    nsFolderList.style.display = "block";
  }
  btn.innerHTML = origHTML;
  btn.style.pointerEvents = "";
});
document.addEventListener("click", (e) => {
  if (!nsFolderList.contains(e.target) && e.target.id !== "ns-folder-btn") {
    nsFolderList.style.display = "none";
  }
});
nsApply.addEventListener("click", async () => {
  const name = nsName.value.trim();
  if (!name) { nsError.textContent = "Введите название"; return; }
  nsApply.disabled = true;
  nsApply.textContent = "Создаю…";
  nsError.textContent = "";
  try {
    const res = await fetch("/api/session/new", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name,
        cwd: nsCwd.value.trim(),
        agent: nsAgent.value,
        remoteControl: nsRcToggle.classList.contains("on"),
      }),
    });
    const data = await res.json();
    if (!res.ok) {
      nsError.textContent = data.error || "Ошибка";
      nsApply.disabled = false;
      nsApply.textContent = "Создать";
    } else {
      nsApply.textContent = "✓ Готово";
      setTimeout(() => { nsModal.style.display = "none"; }, 600);
      // Ждём пока новая сессия появится в snapshot (по совпадению title), затем открываем её панель
      let tries = 0;
      const findInterval = setInterval(() => {
        tries++;
        if (tries > 25) { clearInterval(findInterval); return; }
        const found = (sessionsCache || []).find(s => data.sessionId ? s.sessionId === data.sessionId : s.title === name);
        if (found) {
          clearInterval(findInterval);
          onCardClick(found.sessionId);
        }
      }, 800);
    }
  } catch (e) {
    nsError.textContent = "Сетевая ошибка: " + e.message;
    nsApply.disabled = false;
    nsApply.textContent = "Создать";
  }
});


// Chrome F11/Cmd+Ctrl+F fullscreen detection: when toolbar auto-slides over the page,
// add body.chrome-fs class so CSS bumps top padding and our topbar stays visible underneath.
// Mobile (iPhone PWA / Safari) is always "fullscreen" by these metrics — skip there.
function updateChromeFsClass() {
  const isMobile = window.matchMedia("(max-width: 768px)").matches;
  const isFs = !isMobile && window.outerHeight >= screen.height - 2;
  document.body.classList.toggle("chrome-fs", isFs);
}
window.addEventListener("resize", updateChromeFsClass);
updateChromeFsClass();

// iOS PWA vh: используем 100vh в CSS (в iOS всегда = full screen 852, не зависит
// от touch). Динамический JS-подсчёт --vh (v1.0.59-60) не сработал: window.resize
// не срабатывает при iOS-свайпе, --vh замерзал на initial 793.

// DEBUG: panel показывающая live-размеры viewport и safe-area. Активируется только
// через ?debug=vp в URL или localStorage.setItem('vpDebug','1'). Оставлено как
// диагностический инструмент на будущее.
if (new URLSearchParams(location.search).get("debug") === "vp" || localStorage.getItem("vpDebug") === "1") {
  const dbg = document.createElement("div");
  dbg.style.cssText = "position:fixed;top:70px;right:4px;z-index:9999;background:rgba(0,0,0,0.85);color:#0f0;font:10px/1.3 monospace;padding:6px 8px;border-radius:6px;pointer-events:none;text-align:right;";
  document.body.appendChild(dbg);
  const probe = document.createElement("div");
  probe.style.cssText = "position:fixed;bottom:0;left:0;width:0;height:0;padding-bottom:env(safe-area-inset-bottom,0);padding-top:env(safe-area-inset-top,0);visibility:hidden;pointer-events:none;";
  document.body.appendChild(probe);
  const upd = () => {
    const cs = getComputedStyle(probe);
    const sat = parseFloat(cs.paddingTop) || 0;
    const sab = parseFloat(cs.paddingBottom) || 0;
    const vv = window.visualViewport;
    dbg.innerHTML = "wnd " + window.innerWidth + "×" + window.innerHeight +
      "<br>scr " + screen.width + "×" + screen.height +
      "<br>vv " + (vv ? Math.round(vv.width) + "×" + Math.round(vv.height) + " oy=" + Math.round(vv.offsetTop) : "n/a") +
      "<br>saT " + sat + " saB " + sab +
      "<br>dvh " + document.documentElement.clientHeight +
      "<br>scrY " + Math.round(window.scrollY) +
      "<br>PWA " + (window.matchMedia("(display-mode: standalone)").matches ? "yes" : "no");
  };
  upd();
  window.addEventListener("resize", upd);
  window.addEventListener("scroll", upd);
  if (window.visualViewport) {
    window.visualViewport.addEventListener("resize", upd);
    window.visualViewport.addEventListener("scroll", upd);
  }
  setInterval(upd, 500);
}

// iOS Safari fix: после закрытия клавиатуры env(safe-area-inset-bottom) обнуляется,
// composer прижимается к нижнему краю без отступа над home indicator.
// Решение: одноразово измерить реальный safe-area-inset-bottom и сохранить в CSS
// переменную --safe-bottom. Дальше эту переменную использует composer-wrap вместо
// прямого env() — iOS не может её обнулить, потому что это уже статичное JS-значение.
function measureSafeBottom() {
  const probe = document.createElement("div");
  probe.style.cssText = "position:fixed;bottom:0;left:0;height:0;padding-bottom:env(safe-area-inset-bottom,0);visibility:hidden;pointer-events:none;";
  document.body.appendChild(probe);
  requestAnimationFrame(() => {
    const pb = parseFloat(getComputedStyle(probe).paddingBottom) || 0;
    if (pb > 0) {
      // Запомнили только если реально что-то намерили. Иначе оставляем fallback env().
      document.documentElement.style.setProperty("--safe-bottom", pb + "px");
    }
    probe.remove();
  });
}
measureSafeBottom();
// Повторно после первой interaction (иногда safe-area меряется 0 на самом старте
// когда PWA ещё не полностью настроил viewport).
window.addEventListener("load", () => setTimeout(measureSafeBottom, 500), { once: true });



// Idle-timeout: 30 мин без активности → logout. При полном закрытии браузера/PWA cookie стирается сама
// (session cookie без Max-Age) → ре-логин при следующем открытии.
const IDLE_MS = 30 * 60 * 1000;
let idleTimer = null;
async function doLogout() {
  try { await fetch("/api/logout", { method: "POST" }); } catch {}
  location.href = "/login";
}
function resetIdle() {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(doLogout, IDLE_MS);
}
["mousedown","mousemove","keydown","touchstart","scroll","click","focus"].forEach(ev =>
  document.addEventListener(ev, resetIdle, { passive: true, capture: true })
);
resetIdle();

// Глобальный перехватчик 401 — если сервер сказал unauthorized, гоним на /login.
const _origFetch = window.fetch.bind(window);
window.fetch = async (...args) => {
  const res = await _origFetch(...args);
  if (res.status === 401) { location.href = "/login"; }
  return res;
};
updateWelcome();  // show on initial load

// Список моделей грузится с сервера (/api/models — извлекается из бинарника claude,
// обновляется автоматом при апдейте CLI). До ответа сервера — минимальный fallback.
let MODELS = [
  { id: "claude-opus-5", label: "Opus 5", alias: "claude-opus-5" },
  { id: "claude-fable-5", label: "Fable 5", alias: "claude-fable-5" },
];
let MODELS_BY_AGENT = { claude: MODELS, kimi: [], agy: [], codex: [] };
// claude-opus-4-8 → "Opus 4.8"; claude-haiku-4-5 → "Haiku 4.5"; claude-fable-5 → "Fable 5"
function modelIdToLabelRaw(id) {
  const m = id.match(/^claude-([a-z]+)-(\\d+)(?:-(\\d+))?$/);
  if (!m) return id.replace(/^claude-/, "");
  const fam = m[1].charAt(0).toUpperCase() + m[1].slice(1);
  return fam + " " + m[2] + (m[3] ? "." + m[3] : "");
}
async function loadModels() {
  try {
    const r = await fetch("/api/models");
    const d = await r.json();
    if (Array.isArray(d.models) && d.models.length) {
      // alias = полный id: он всегда валиден для /model, в отличие от коротких (opus/fable),
      // которые указывают на «последнюю» модель семейства и могут увести не туда.
      MODELS = d.models.map(id => ({ id, label: modelIdToLabelRaw(id), alias: id }));
      MODELS_BY_AGENT.claude = MODELS;
    }
    if (d.byAgent && typeof d.byAgent === "object") {
      for (const k of ["kimi", "agy", "codex"]) {
        if (Array.isArray(d.byAgent[k])) MODELS_BY_AGENT[k] = d.byAgent[k];
      }
    }
    // Перерисовать шапки открытых панелей — label мог быть из fallback-списка
    for (const sid of panels.keys()) updatePanelHeader(sid);
  } catch {}
}
loadModels();
function modelsForAgent(agent) {
  const list = MODELS_BY_AGENT[agent || "claude"];
  return (Array.isArray(list) && list.length) ? list : MODELS;
}
function modelIdToLabel(id, agent) {
  if (!id) return "модель";
  const list = modelsForAgent(agent);
  const m = list.find(x => x.id === id) || MODELS.find(x => x.id === id);
  return m ? m.label : modelIdToLabelRaw(id);
}
// Открыть dropdown с моделями. Клик по пункту → шлём /model <alias> в TUI.
function effortShortLabel(ef) {
  const map = { low: "L", medium: "Med", high: "H", xhigh: "XH", max: "Max", ultra: "U" };
  return map[ef] || (ef ? ef[0].toUpperCase() : "");
}
function openModelMenu(sid, panelEl) {
  const s = findSession(sid);
  if (!s || !s.tty) return;  // мёртвая сессия — некуда слать
  const btn = panelEl.querySelector(".model-btn");
  dismissAgentMenu?.();
  const existing = panelEl.querySelector(".model-menu");
  if (existing) { existing.remove(); return; }  // toggle
  const list = modelsForAgent(s.agent);
  const menu = document.createElement("div");
  menu.className = "model-menu";
  menu.innerHTML = list.map(m => {
    const cur = m.id === s.model ? "current" : "";
    const hasEff = Array.isArray(m.efforts) && m.efforts.length > 0;
    const pills = hasEff
      ? \`<div class="effort-pills">\${m.efforts.map(ef => \`<button class="effort-pill \${cur && ef === s.effort ? "current" : ""}" data-alias="\${m.alias}" data-effort="\${ef}" title="Thinking: \${ef}">\${effortShortLabel(ef)}</button>\`).join("")}</div>\`
      : "";
    return \`<div class="model-menu-row"><button class="model-menu-item \${cur}" data-alias="\${m.alias}" data-has-efforts="\${hasEff ? "1" : ""}">\${m.label}</button>\${pills}</div>\`;
  }).join("");
  btn.appendChild(menu);
  menu.addEventListener("click", async (e) => {
    e.stopPropagation();
    const pill = e.target.closest(".effort-pill");
    const item = pill || e.target.closest(".model-menu-item");
    if (!item) return;
    // Если у модели есть выбор L/H/M, клик по самому названию модели не переключает её —
    // нужно явно нажать одну из кнопок L/H/M.
    if (!pill && item.dataset.hasEfforts === "1") {
      const row = item.closest(".model-menu-row");
      const pillsEl = row && row.querySelector(".effort-pills");
      if (pillsEl) {
        pillsEl.style.outline = "2px solid #58a6ff";
        pillsEl.style.borderRadius = "4px";
        setTimeout(() => { pillsEl.style.outline = ""; }, 900);
      }
      return;
    }
    const alias = item.dataset.alias;
    const effort = item.dataset.effort || undefined;
    menu.remove();
    const labelEl = btn.querySelector(".model-label");
    const prevText = labelEl ? labelEl.textContent : "";
    if (labelEl) labelEl.textContent = "…";
    btn.classList.add("disabled");
    // Шлём /model <alias> (+ effort для Kimi/Codex) в TUI через существующий send endpoint
    try {
      const res = await fetch("/api/session/" + sid + "/send", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "/model " + alias, effort }),
      });
      const data = await res.json();
      if (data.error) {
        alert("Не удалось переключить модель: " + data.error);
        if (labelEl) labelEl.textContent = prevText;
        refreshFeedPanel(sid);
      } else {
        s.model = alias;
        s.effort = data.effort || effort;
        updatePanelHeader(sid);
        refreshFeedPanel(sid);
      }
    } catch (err) {
      alert("Сеть: " + err.message);
      if (labelEl) labelEl.textContent = prevText;
    } finally {
      btn.classList.remove("disabled");
    }
  });
  // Клик вне меню закрывает его
  const onOutside = (e) => {
    if (!menu.contains(e.target) && e.target !== btn) {
      menu.remove();
      document.removeEventListener("click", onOutside);
    }
  };
  setTimeout(() => document.addEventListener("click", onOutside), 0);
}
const AGENT_LIST = [
  { id: "claude", label: "Claude" },
  { id: "kimi", label: "Kimi" },
  { id: "agy", label: "Antigravity" },
  { id: "codex", label: "Codex" },
];
function agentIconSrc(id) {
  return "/icons/agent-" + id + ".svg";
}
const AUTOMATION_LABELS = {
  active: "Автоматический режим подтверждён",
  manual: "Автоматический режим не включён",
  pending: "Ожидаем подтверждения режима",
};
let dismissAgentMenu = null;
function openAgentMenu(sid, panelEl) {
  const s = findSession(sid);
  if (!s || !s.tty) return;
  const picker = panelEl.querySelector(".agent-picker");
  const btn = picker.querySelector(".agent-btn");
  const wasOpen = btn.getAttribute("aria-expanded") === "true";
  dismissAgentMenu?.();
  if (wasOpen || btn.disabled) return;
  const curAgent = s.agent || "claude";
  const menu = document.createElement("div");
  menu.className = "agent-menu";
  menu.setAttribute("role", "group");
  menu.setAttribute("aria-label", "Выбор агента");
  menu.innerHTML = AGENT_LIST.map(a => {
    const current = a.id === curAgent;
    return \`<button type="button" class="model-menu-item \${current ? "current" : ""}" data-agent="\${a.id}" aria-pressed="\${current}"><img class="agent-icon" src="\${agentIconSrc(a.id)}" alt=""> <span>\${a.label}</span></button>\`;
  }).join("") + (s.automation ? '<div class="agent-mode-status">' + AUTOMATION_LABELS[s.automation] + '</div>' : "");
  picker.appendChild(menu);
  btn.setAttribute("aria-expanded", "true");
  const onOutside = (e) => {
    if (!picker.contains(e.target)) dismissAgentMenu();
  };
  const onEscape = (e) => {
    if (e.key !== "Escape") return;
    dismissAgentMenu();
    btn.focus();
  };
  dismissAgentMenu = () => {
    menu.remove();
    btn.setAttribute("aria-expanded", "false");
    document.removeEventListener("click", onOutside);
    picker.removeEventListener("keydown", onEscape);
    dismissAgentMenu = null;
  };
  document.addEventListener("click", onOutside);
  picker.addEventListener("keydown", onEscape);
  menu.addEventListener("click", async (e) => {
    e.stopPropagation();
    const item = e.target.closest(".model-menu-item");
    if (!item) return;
    const targetAgent = item.dataset.agent;
    dismissAgentMenu();
    if (targetAgent === curAgent) { btn.focus(); return; }
    btn.setAttribute("aria-busy", "true");
    btn.disabled = true;
    try {
      const res = await fetch("/api/session/" + sid + "/switch-agent", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ agent: targetAgent }),
      });
      const data = await res.json();
      if (!res.ok || data.error) {
        alert("Не удалось переключить агента: " + (data.error || res.status));
      } else {
        s.agent = targetAgent;
        updatePanelHeader(sid);
        refreshFeedPanel(sid);
      }
    } catch (err) {
      alert("Сеть: " + err.message);
    } finally {
      btn.removeAttribute("aria-busy");
      updatePanelHeader(sid);
      if (document.activeElement === document.body) btn.focus();
    }
  });
}
function updatePanelHeader(sid) {
  const p = panels.get(sid);
  if (!p) return;
  const s = findSession(sid);
  if (!s) return;
  const titleEl = p.el.querySelector(".title-main");
  const cwdEl = p.el.querySelector(".cwd-line");
  const meta = s.pid > 0 ? "  ·  pid " + s.pid : "";
  const agentBtn = p.el.querySelector(".agent-btn");
  if (agentBtn) {
    const agent = AGENT_LIST.find(a => a.id === s.agent) || AGENT_LIST[0];
    const icon = agentBtn.querySelector(".agent-icon");
    const src = agentIconSrc(agent.id);
    if (icon.getAttribute("src") !== src) icon.setAttribute("src", src);
    const automationLabel = AUTOMATION_LABELS[s.automation];
    agentBtn.title = agent.label + " · Переключить агента" + (automationLabel ? " · " + automationLabel : "");
    agentBtn.setAttribute("aria-label", agentBtn.title);
    agentBtn.disabled = !s.tty || agentBtn.hasAttribute("aria-busy");
    agentBtn.classList.toggle("external", agent.id !== "claude");
  }
  const agentTerminal = p.el.querySelector(".agent-terminal");
  if (agentTerminal) agentTerminal.hidden = s.agent !== "agy" || !s.tty;
  // Обновляем label модели. Если сессия мёртвая — disabled (нет TUI куда слать /model).
  const modelBtn = p.el.querySelector(".model-btn");
  const modelLabel = p.el.querySelector(".model-label");
  if (modelBtn && modelLabel) {
    const baseLabel = modelIdToLabel(s.model, s.agent);
    modelLabel.textContent = s.effort ? (baseLabel + " · " + effortShortLabel(s.effort)) : baseLabel;
    modelBtn.classList.toggle("disabled", !s.tty);
    modelBtn.title = s.model || "Модель ещё не известна";
  }
  if (s.title) {
    titleEl.textContent = s.title;
    titleEl.style.display = "";
    cwdEl.textContent = s.cwdLabel + meta;
    cwdEl.style.display = "none";  // hide path when title is set; tap title to reveal
  } else {
    titleEl.style.display = "none";
    cwdEl.textContent = s.cwdLabel + meta;
    cwdEl.style.display = "";
  }
  const warnEl = p.el.querySelector(".warn");
  if (s.isSelf) {
    warnEl.textContent = "Это твоя текущая сессия (через /remote-control). Отправка отсюда зациклит канал — поле заблокировано.";
    warnEl.classList.add("self");
    warnEl.style.display = "";
  } else if (s.isDesktop) {
    warnEl.textContent = "Это Claude Desktop сессия — отправка из дашборда недоступна (нет tty). Открой окно вручную.";
    warnEl.classList.remove("self");
    warnEl.style.display = "";
  } else if (s.kidDash && s.kidDash.isBlocked) {
    // Ребёнок-чат сессия + child_active = блокируем композер с баннером + Override-кнопка
    warnEl.classList.remove("self");
    warnEl.classList.add("kid-locked");
    const subj = s.kidDash.currentSubject ? \` (\${s.kidDash.currentSubject})\` : "";
    const until = s.kidDash.expectedEnd ? new Date(s.kidDash.expectedEnd).toLocaleTimeString().slice(0,5) : "";
    const untilTxt = until ? \`, до \${until}\` : "";
    warnEl.innerHTML = \`🔒 Ребёнок сейчас на уроке\${subj}\${untilTxt} — композер заблокирован. <button class="kid-override-btn">Override</button>\`;
    warnEl.style.display = "";
    const overrideBtn = warnEl.querySelector(".kid-override-btn");
    if (overrideBtn) {
      overrideBtn.addEventListener("click", async () => {
        if (!confirm("Точно прервать урок ребёнка? Композер разблокируется на 60 секунд.")) return;
        try {
          const r = await fetch("/api/kid-dash/override", { method: "POST" });
          if (r.ok) {
            overrideBtn.textContent = "✓ разблокировано";
            overrideBtn.disabled = true;
          } else {
            alert("Не удалось разблокировать: " + r.status);
          }
        } catch (e) { alert("Сеть: " + e); }
      });
    }
  } else {
    warnEl.classList.remove("kid-locked");
    warnEl.style.display = "none";
  }
  const blocked = s.isDesktop || s.isSelf || (s.kidDash && s.kidDash.isBlocked);
  p.el.querySelector("textarea").disabled = blocked;
  p.el.querySelector(".send-btn").disabled = blocked;
  // Status-line между feed и composer (стиль claude code: ✻ Думает… (1m 26s · ↑ 3.7k tokens))
  const statusLine = p.el.querySelector(".status-line");
  if (statusLine) {
    const externalStatus = s.agent && s.agent !== "claude";
    const labels = {
      thinking: externalStatus ? "Работает…" : "Думает…",
      tool: s.activityDetail || (externalStatus ? "Выполняет действие…" : "Запускает инструмент…"),
      waiting: "Готов к ответу",
      attention: "Ждёт ответа пользователя",
      unknown: s.agent === "agy" ? "Статус в выводе Antigravity" : "Ожидает журнал агента…",
    };
    // Сброс inline display — если старая версия кода выставила display:none через .style,
    // оно перебьёт новый класс. CSS .status-line управляет высотой через min-height + visibility.
    statusLine.style.display = "";
    if (s.limitHit && s.tty) {
      // Лимит исчерпан — особый статус + кнопка разбудить
      statusLine.className = "status-line limit";
      statusLine.innerHTML = '<span class="claude-mark">⚠</span><span class="status-text">Лимит исчерпан' + (s.limitResetAt ? \` (сброс \${s.limitResetAt})\` : "") + '</span><button class="wake-btn" data-sid="' + sid + '">Разбудить</button>';
      statusLine.querySelector(".wake-btn").addEventListener("click", async (e) => {
        const btn = e.currentTarget;
        btn.disabled = true; btn.textContent = "…";
        try {
          const r = await fetch("/api/session/" + sid + "/wake", { method: "POST" });
          if (!r.ok) { const d = await r.json().catch(()=>({})); alert("Ошибка: " + (d.error || r.status)); }
          else btn.textContent = "✓";
        } catch (e2) { alert("Сеть: " + e2.message); }
        setTimeout(() => { btn.disabled = false; btn.textContent = "Разбудить"; }, 3000);
      });
    } else if (!s.tty || (s.status === "unknown" && !externalStatus)) {
      // Только если нет tty или совсем неизвестно — скрываем (высота зарезервирована через CSS).
      statusLine.className = "status-line hidden";
      statusLine.innerHTML = "";
    } else if (s.status === "idle") {
      // Idle через эвристику (> 10 мин неактивности) — но terminal-сессия живая,
      // показываем как «Готов к ответу», пользователь должен видеть что сессия доступна.
      statusLine.className = "status-line waiting";
      let markEl2 = statusLine.querySelector('.claude-mark');
      let textEl2 = statusLine.querySelector('.status-text');
      const idleText = "Готов к ответу";
      if (!markEl2 || !textEl2) {
        statusLine.innerHTML = '<span class="claude-mark">✻</span><span class="status-text">' + idleText + '</span>';
      } else if (textEl2.textContent !== idleText) {
        textEl2.textContent = idleText;
      }
    } else {
      statusLine.className = "status-line " + s.status;
      let extras = [];
      if (s.busySince && (s.status === "thinking" || s.status === "tool")) {
        const ageSec = Math.floor((Date.now() - new Date(s.busySince).getTime()) / 1000);
        if (ageSec > 0) {
          const m = Math.floor(ageSec / 60);
          const sec = ageSec % 60;
          extras.push(m > 0 ? \`\${m}m \${sec}s\` : \`\${sec}s\`);
        }
      }
      if (s.inputTokens && s.inputTokens > 0) {
        const t = s.inputTokens >= 1000 ? (s.inputTokens / 1000).toFixed(1) + "k" : s.inputTokens.toString();
        extras.push(\`~\${t} ctx\`);
      }
      const suffix = extras.length ? \` (\${extras.join(" · ")})\` : "";
      const newText = (labels[s.status] || s.status) + suffix;
      // Обновляем только textContent существующего span'а — иначе при каждом SSE event (раз в 2с)
      // innerHTML переписывается, DOM-узлы пересоздаются, и анимация claude-pulse у .claude-mark
      // стартует с нуля → визуально моргает. Через textContent анимация продолжается плавно.
      let markEl = statusLine.querySelector('.claude-mark');
      let textEl = statusLine.querySelector('.status-text');
      if (!markEl || !textEl) {
        statusLine.innerHTML = '<span class="claude-mark">✻</span><span class="status-text">' + escapeHtml(newText) + '</span>';
      } else if (textEl.textContent !== newText) {
        textEl.textContent = newText;
      }
    }
  }
}

async function refreshFeedPanel(sid) {
  const p = panels.get(sid);
  if (!p) return;
  try {
    // Статус приходит через SSE (раз в 2с) → не дёргаем отдельный /status fetch отсюда.
    // Раньше параллельный /status мог вернуть значение, отличное от SSE-snapshot
    // (особенно если jsonl-fallback срабатывал по-разному), и cached.status флапал
    // между двумя источниками → status-line моргала.
    const res = await fetch("/api/session/" + sid + "/messages", { cache: "no-store" });
    if (!res.ok) return;
    const msgs = await res.json();
    const feed = p.el.querySelector(".feed");
    // Не ломать выделение, если пользователь сейчас выделяет текст внутри этой панели
    const sel = window.getSelection();
    if (sel && sel.toString().length > 0 && p.el.contains(sel.anchorNode)) return;
    // Skip если контент не изменился (избегаем лишних перерисовок)
    const html = msgs.map(m => {
      if (m.role === "question" && m.question) {
        const q = m.question;
        // Anti-flicker: если эту карточку мы недавно отправили (Далее/Отправить), но answered=true
        // ещё не появилось в jsonl — рисуем её с классом submitting (зелёный фон), это показывает
        // пользователю что ответ ушёл, но не блокирует рендер других карточек (например Q2).
        const isSubmittingThis = !q.answered && questionSubmitting.get(sid) === q.toolUseId;
        // Если ответ — свободный текст (не совпадает ни с одним label-варианта), то это и есть free-text-ответ.
        // В таком случае подсветим free-text-опцию и покажем В НЕЙ сам текст пользователя как label.
        const isFreeTextAnswer = q.answered && q.answeredWith && !q.options.some(opt => opt.label === q.answeredWith);
        const optsHtml = q.options.map((o, i) => {
          const label = (o.label || "").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;");
          const desc = (o.description || "").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;");
          if (q.answered) {
            // Для free-text-ответа — особый рендер у isFreeText-опции
            if (isFreeTextAnswer && o.isFreeText) {
              const userText = (q.answeredWith || "").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;");
              const tuiNum = o.tuiNum || (i + 1);
              return \`<div class="q-opt picked free-text-answered"><span class=q-check>●</span><span class=q-num>\${tuiNum}</span><span class=q-label>\${userText}</span></div>\`;
            }
            const isPicked = q.answeredWith && q.answeredWith === o.label;
            const tuiNum = o.tuiNum || (i + 1);
            return \`<div class="q-opt \${isPicked?"picked":""}"><span class=q-check>\${isPicked?"●":""}</span><span class=q-num>\${tuiNum}</span><span class=q-label>\${label}</span>\${desc?\`<div class=q-desc>\${desc}</div>\`:""}</div>\`;
          }
          const isFree = !!o.isFreeText;
          const labelHtml = (isFree && (!label || /^Свой вариант/i.test(label))) ? "Свой вариант" : label;
          const freeInputHtml = isFree
            ? \`<input type="text" class="q-free-input" placeholder="Введите свой ответ…" \${q.answered?"disabled":""} />\`
            : "";
          const tuiNum = o.tuiNum || (i + 1);
          // Опции кликабельные и в single-tab, и в multi-tab — выбор применяется к текущей вкладке.
          return \`<button class="q-opt active \${isFree?"free-text":""}" data-idx="\${tuiNum}" \${isFree?"data-free-text=\\"1\\"":""}><span class=q-num>\${tuiNum}</span><span class=q-label>\${labelHtml}</span>\${desc?\`<div class=q-desc>\${desc}</div>\`:""}\${freeInputHtml}</button>\`;
        }).join("");
        // Multi-step счётчик "N из M" — считаем checkbox-иконки в header.
        // ☐/▢ — pending, ☑/✓/✔/▣ — done. Текущий шаг = done + 1 (сам вопрос ещё не отвечен).
        let stepBadge = "";
        if (q.header) {
          const total = (q.header.match(/[☐☑✓✔▢▣]/g) || []).length;
          const done = (q.header.match(/[☑✓✔▣]/g) || []).length;
          if (total > 1) {
            const current = Math.min(done + 1, total);
            stepBadge = \`<span class=q-step>\${current} из \${total}</span> · \`;
          }
        }
        const headerHtml = q.header ? \`<div class=q-header>\${stepBadge}\${q.header.replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;")}</div>\` : "";
        // Если ответ — free-text, но в options нет isFreeText-опции (старые jsonl-вопросы без TUI-обогащения),
        // дорисуем синтетическую «Свой вариант» в конец, с пользовательским текстом
        const hasFreeTextOpt = q.options.some(o => o.isFreeText);
        const extraFreeTextHtml = (q.answered && isFreeTextAnswer && !hasFreeTextOpt)
          ? \`<div class="q-opt picked free-text-answered"><span class=q-check>●</span><span class=q-num>5</span><span class=q-label>\${(q.answeredWith||"").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;")}</span></div>\`
          : "";
        const isMultiTab = !!q.isMultiTab;
        const isSubmitReview = !!q.isSubmitReview;
        const statusHtml = q.answered
          ? \`<div class=q-status>✓ отвечено</div>\`
          : isMultiTab
            ? (isSubmitReview
                ? \`<div class="q-status multitab">Финальный шаг — отправить все ответы или отменить.</div>\`
                : \`<div class="q-status multitab">Выбери ответ, потом нажми «Далее». В этом опросе несколько вопросов — после Далее покажется следующий.</div>\`)
            : \`<div class=q-status>⚠ ждёт твой выбор</div>\`;
        // Single-tab — Отправить/Отмена. Multi-tab — Далее (или Отправить ответы на финальном экране).
        const actionsHtml = q.answered
          ? ""
          : isMultiTab
            ? (isSubmitReview
                ? \`<div class="q-actions"><button class="q-final-submit" type="button">✓ Отправить ответы</button><button class="q-rawkey q-esc" data-key="escape" type="button">Отмена</button></div>\`
                : \`<div class="q-actions"><button class="q-next-tab" type="button" disabled>Далее</button><button class="q-rawkey q-esc" data-key="escape" type="button">Esc</button></div>\`)
            : \`<div class="q-actions"><button class="q-confirm" type="button">Отправить</button><button class="q-cancel" type="button">Отмена</button></div>\`;
        const cardClass = "q-card" + (isSubmittingThis ? " submitting" : "");
        return \`<div class="msg question \${q.answered?"answered":"open"}" data-tool-use-id="\${q.toolUseId}"><div class="who">вопрос</div><div class="\${cardClass}" data-tool-use-id="\${q.toolUseId}">\${headerHtml}<div class=q-question>\${renderMd(q.question)}</div><div class=q-opts>\${optsHtml}\${extraFreeTextHtml}</div>\${actionsHtml}\${statusHtml}</div></div>\`;
      }
      const who = { user: "Вы", assistant: "Ответ", progress: "Ход работы", tool: "Действие" }[m.role] || "";
      return \`
      <div class="msg \${m.role}">
        <div class="who">\${who}</div>
        <div class="body">\${renderMd(m.text)}</div>
      </div>
    \`;
    }).join("");
    // Anti-flicker очистка: если у submitting-карточки появилось answered=true в jsonl,
    // чистим локальное состояние. Сам рендер уже учитывает submitting через класс на карточке
    // (см. isSubmittingThis в html), поэтому рефреш фида НЕ блокируется — Q2 в multi-tab появится
    // сразу при переключении TUI, без ожидания записи Q1 в jsonl.
    const submittingTid = questionSubmitting.get(sid);
    if (submittingTid) {
      const matchedAnswered = msgs.some(m =>
        m.role === "question" && m.question &&
        m.question.toolUseId === submittingTid && m.question.answered);
      const stillOpen = msgs.some(m =>
        m.role === "question" && m.question &&
        m.question.toolUseId === submittingTid && !m.question.answered);
      if (matchedAnswered || !stillOpen) {
        questionSubmitting.delete(sid);
        questionSelections.delete(sid);
        questionFreeTexts.delete(sid);
        const t = questionFastPollTimers.get(sid);
        if (t) { clearInterval(t); questionFastPollTimers.delete(sid); }
      }
    }
    if (p.lastFeedHtml === html) return;
    p.lastFeedHtml = html;
    const nearBottom = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 60;
    feed.innerHTML = html;
    applyQuestionSelection(p, sid);
    if (nearBottom) feed.scrollTop = feed.scrollHeight;
  } catch {}
}

// Полл TUI-зеркала для multi-tab control карточек: каждую секунду обновляет содержимое <pre.q-tui-mirror>
async function refreshTuiMirror(sid) {
  const p = panels.get(sid);
  if (!p) return;
  const mirrors = p.el.querySelectorAll(".q-tui-mirror, .agent-terminal[open]:not([hidden]) pre");
  if (!mirrors.length) return;
  try {
    const r = await fetch("/api/session/" + sid + "/tui-mirror", { cache: "no-store" });
    if (!r.ok) return;
    const { content } = await r.json();
    for (const mirror of mirrors) if (mirror.textContent !== content) mirror.textContent = content;
  } catch {}
}

function openPanel(sid) {
  const s = findSession(sid);
  if (!s) return;
  const el = document.createElement("div");
  el.className = "panel";
  el.dataset.sid = sid;
  el.innerHTML = \`
    <div class="panel-header">
      <div class="title-block">
        <div class="title-main"></div>
        <div class="cwd-line"></div>
      </div>
      <div class="agent-picker">
        <button type="button" class="agent-btn" aria-expanded="false" aria-label="Переключить агента">
          <img class="agent-icon" alt="">
        </button>
      </div>
      <button class="model-btn" title="Модель">
        <span class="model-label">…</span>
      </button>
      <button class="focus-btn" title="Поднять окно терминала">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="3"/></svg>
      </button>
      <button class="interrupt-btn">Stop</button>
      <button class="close-btn">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><line x1="6" y1="6" x2="18" y2="18"/><line x1="6" y1="18" x2="18" y2="6"/></svg>
      </button>
    </div>
    <div class="warn" style="display:none"></div>
    <div class="feed"><div class="msg"><div class="who">…</div><div class="body">загружаю</div></div></div>
    <details class="agent-terminal" hidden><summary>Вывод Antigravity</summary><pre></pre></details>
    <div class="status-line" style="display:none"><span class="claude-mark">✻</span><span class="status-text"></span></div>
    <div class="composer-wrap">
      <div class="send-error"></div>
      <div class="send-hint" style="display:none"></div>
      <div class="attachments" style="display:none"></div>
      <div class="composer">
        <input type="file" class="file-input" style="display:none" multiple>
        <button class="attach-btn">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48"/></svg>
        </button>
        <textarea placeholder="Сообщение" rows="1"></textarea>
        <button class="mic-btn">
          <svg class="mic-icon" viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="0" stroke-linecap="round" stroke-linejoin="round"><path d="M12 14a3.5 3.5 0 0 0 3.5-3.5V5a3.5 3.5 0 0 0-7 0v5.5A3.5 3.5 0 0 0 12 14z"/><path d="M19 10.5a1 1 0 1 0-2 0 5 5 0 0 1-10 0 1 1 0 1 0-2 0 7 7 0 0 0 6 6.93V20H9a1 1 0 1 0 0 2h6a1 1 0 1 0 0-2h-2v-2.57A7 7 0 0 0 19 10.5z" fill-opacity="0.85"/></svg>
          <svg class="mic-spin" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" aria-hidden="true"><path d="M12 3a9 9 0 1 1-9 9"/></svg>
          <svg class="rec-waves" viewBox="0 0 27 18" preserveAspectRatio="xMidYMid meet" aria-hidden="true"><rect x="0" y="6" width="3" height="6" rx="1.5" fill="#fff"><animate attributeName="y" values="6;1;6" keyTimes="0;0.5;1" dur="0.9s" begin="0s" repeatCount="indefinite"/><animate attributeName="height" values="6;16;6" keyTimes="0;0.5;1" dur="0.9s" begin="0s" repeatCount="indefinite"/></rect><rect x="6" y="3" width="3" height="12" rx="1.5" fill="#fff"><animate attributeName="y" values="3;0;3" keyTimes="0;0.5;1" dur="0.9s" begin="0.15s" repeatCount="indefinite"/><animate attributeName="height" values="12;18;12" keyTimes="0;0.5;1" dur="0.9s" begin="0.15s" repeatCount="indefinite"/></rect><rect x="12" y="0" width="3" height="18" rx="1.5" fill="#fff"><animate attributeName="y" values="0;3;0" keyTimes="0;0.5;1" dur="0.9s" begin="0.3s" repeatCount="indefinite"/><animate attributeName="height" values="18;12;18" keyTimes="0;0.5;1" dur="0.9s" begin="0.3s" repeatCount="indefinite"/></rect><rect x="18" y="3" width="3" height="12" rx="1.5" fill="#fff"><animate attributeName="y" values="3;0;3" keyTimes="0;0.5;1" dur="0.9s" begin="0.45s" repeatCount="indefinite"/><animate attributeName="height" values="12;18;12" keyTimes="0;0.5;1" dur="0.9s" begin="0.45s" repeatCount="indefinite"/></rect><rect x="24" y="6" width="3" height="6" rx="1.5" fill="#fff"><animate attributeName="y" values="6;1;6" keyTimes="0;0.5;1" dur="0.9s" begin="0.6s" repeatCount="indefinite"/><animate attributeName="height" values="6;16;6" keyTimes="0;0.5;1" dur="0.9s" begin="0.6s" repeatCount="indefinite"/></rect></svg>
        </button>
        <button class="send-btn" style="display:none">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/></svg>
        </button>
      </div>
    </div>
  \`;
  document.getElementById("panels").appendChild(el);

  // Click-to-copy for code blocks, inline code, and link-copy buttons
  // Сохраняем введённый текст free-text input + автоматически выбираем этот вариант (если ещё не выбран)
  el.querySelector(".feed").addEventListener("input", (e) => {
    if (e.target.classList && e.target.classList.contains("q-free-input")) {
      const card = e.target.closest(".q-card");
      const btn = e.target.closest("button.q-opt");
      const toolUseId = card?.dataset.toolUseId;
      const idx = btn ? parseInt(btn.dataset.idx, 10) : 0;
      if (toolUseId) {
        questionFreeTexts.set(sid, { toolUseId, value: e.target.value });
        // Auto-select: если пользователь печатает в этом инпуте — он явно хочет именно эту опцию
        if (idx) {
          const cur = questionSelections.get(sid);
          if (!cur || cur.toolUseId !== toolUseId || cur.idx !== idx) {
            questionSelections.set(sid, { toolUseId, idx });
            const p = panels.get(sid);
            if (p) applyQuestionSelection(p, sid);
          }
        }
      }
    }
  });
  // То же при focusin (на iPad/Mac tap → focus, иногда без click event)
  el.querySelector(".feed").addEventListener("focusin", (e) => {
    if (e.target.classList && e.target.classList.contains("q-free-input")) {
      const card = e.target.closest(".q-card");
      const btn = e.target.closest("button.q-opt");
      const toolUseId = card?.dataset.toolUseId;
      const idx = btn ? parseInt(btn.dataset.idx, 10) : 0;
      if (idx && toolUseId) {
        questionSelections.set(sid, { toolUseId, idx });
        const p = panels.get(sid);
        if (p) applyQuestionSelection(p, sid);
      }
    }
  });
  // Enter в input → submit как клик по «Отправить»
  el.querySelector(".feed").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && e.target.classList && e.target.classList.contains("q-free-input")) {
      e.preventDefault();
      const confirmBtn = e.target.closest(".q-card")?.querySelector("button.q-confirm");
      if (confirmBtn) confirmBtn.click();
    }
  });
  el.querySelector(".feed").addEventListener("click", async (e) => {
    const checkIcon = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>';
    // Клик по полю ввода свободного варианта — тут же выставляем выбор на этот вариант,
    // чтобы при клике Отправить ответ ушёл (раньше user мог печатать без выбора → confirm no-op)
    if (e.target.classList && e.target.classList.contains("q-free-input")) {
      const btn = e.target.closest("button.q-opt");
      const card = e.target.closest(".q-card");
      if (btn && card) {
        const idx = parseInt(btn.dataset.idx, 10);
        const toolUseId = card.dataset.toolUseId;
        if (idx && toolUseId) {
          questionSelections.set(sid, { toolUseId, idx });
          const p = panels.get(sid);
          if (p) applyQuestionSelection(p, sid);
        }
      }
      return;  // не делаем preventDefault — фокус нормально встанет в input
    }
    const qOpt = e.target.closest("button.q-opt.active");
    if (qOpt) {
      e.preventDefault();
      const idx = parseInt(qOpt.dataset.idx, 10);
      const card = qOpt.closest(".q-card");
      const toolUseId = card?.dataset.toolUseId;
      if (!idx || !toolUseId) return;
      const cur = questionSelections.get(sid);
      if (cur && cur.toolUseId === toolUseId && cur.idx === idx) {
        questionSelections.delete(sid);
      } else {
        questionSelections.set(sid, { toolUseId, idx });
      }
      const p = panels.get(sid);
      if (p) {
        applyQuestionSelection(p, sid);
        // Если выбрали free-text — фокус в input
        if (qOpt.dataset.freeText) {
          const input = qOpt.querySelector(".q-free-input");
          if (input) setTimeout(() => input.focus(), 0);
        }
        // Multi-tab — активируем кнопку «Далее»
        const nextBtn = card?.querySelector(".q-next-tab");
        if (nextBtn) nextBtn.disabled = !questionSelections.get(sid);
      }
      return;
    }
    // Multi-tab «Далее» — отправляет выбранный ответ в текущую вкладку + переключается на следующую
    const qNextTab = e.target.closest("button.q-next-tab");
    if (qNextTab) {
      e.preventDefault();
      const sel = questionSelections.get(sid);
      if (!sel) return;
      qNextTab.disabled = true;
      qNextTab.textContent = "Передаю ответ…";
      const card = qNextTab.closest(".q-card");
      // Anti-flicker: помечаем текущую карточку как «submitting» сразу — чтобы при ре-рендере
      // фид не показывал старую (не-answered) копию рядом со следующим вопросом.
      if (card) card.classList.add("submitting");
      questionSubmitting.set(sid, sel.toolUseId);
      // fast-poll, чтоб быстро увидеть answered=true и новый вопрос
      if (!questionFastPollTimers.has(sid)) {
        const timer = setInterval(() => refreshFeedPanel(sid), 300);
        questionFastPollTimers.set(sid, timer);
        setTimeout(() => {
          const t = questionFastPollTimers.get(sid);
          if (t) { clearInterval(t); questionFastPollTimers.delete(sid); }
          questionSubmitting.delete(sid);
        }, 8000);
      }
      let freeText;
      if (card) {
        const selectedBtn = card.querySelector('button.q-opt[data-idx="' + sel.idx + '"]');
        if (selectedBtn && selectedBtn.dataset.freeText) {
          const input = selectedBtn.querySelector(".q-free-input");
          const val = (input && input.value || "").trim();
          if (!val) {
            alert("Введи текст в Свой вариант перед переходом");
            qNextTab.disabled = false; qNextTab.textContent = "Далее";
            card.classList.remove("submitting");
            questionSubmitting.delete(sid);
            return;
          }
          freeText = val;
        }
      }
      try {
        // 1) Зафиксировать ответ в текущей вкладке
        const body = { optionIndex: sel.idx };
        if (freeText) body.freeText = freeText;
        const r1 = await fetch("/api/session/" + sid + "/answer-question", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
        if (!r1.ok) {
          const err = await r1.json().catch(() => ({}));
          alert("Ответ не зафиксирован: " + (err.error || r1.status));
          qNextTab.disabled = false; qNextTab.textContent = "Далее";
          if (card) card.classList.remove("submitting");
          questionSubmitting.delete(sid);
          return;
        }
        // 2) Логика advance:
        //    - Type something (Свой вариант): TUI сам переключается после Enter+текст+Enter → НЕ слать Right
        //    - Обычная опция (1-4): Enter только переключает галку, надо досылать Right
        if (!freeText) {
          await new Promise(r => setTimeout(r, 400));
          await fetch("/api/session/" + sid + "/send-raw-key", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ key: "right" }),
          });
        }
        // selection и submitting очищаются в refreshFeedPanel когда answered=true появится в jsonl
        // (см. логику submittingTid там же)
      } catch (err) {
        alert("Сеть: " + err);
        qNextTab.disabled = false; qNextTab.textContent = "Далее";
      }
      return;
    }
    // Multi-tab «Отправить ответы» (на Submit Review экране) — Enter подтверждает Submit answers
    const qFinalSubmit = e.target.closest("button.q-final-submit");
    if (qFinalSubmit) {
      e.preventDefault();
      qFinalSubmit.disabled = true;
      qFinalSubmit.textContent = "Отправляю…";
      try {
        // Submit Review экран — option 1 = «Submit answers». Шлём idx=1
        const r = await fetch("/api/session/" + sid + "/answer-question", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ optionIndex: 1 }),
        });
        if (!r.ok) {
          const err = await r.json().catch(() => ({}));
          alert("Не удалось отправить: " + (err.error || r.status));
          qFinalSubmit.disabled = false; qFinalSubmit.textContent = "✓ Отправить ответы";
        }
      } catch (err) {
        alert("Сеть: " + err);
        qFinalSubmit.disabled = false; qFinalSubmit.textContent = "✓ Отправить ответы";
      }
      return;
    }
    const qConfirm = e.target.closest("button.q-confirm");
    if (qConfirm) {
      e.preventDefault();
      const sel = questionSelections.get(sid);
      if (!sel) return;
      // Если выбран free-text вариант — забираем значение из input
      const p = panels.get(sid);
      let freeText;
      if (p) {
        const card = p.el.querySelector('.q-card[data-tool-use-id="' + sel.toolUseId + '"]');
        const selectedBtn = card?.querySelector('button.q-opt[data-idx="' + sel.idx + '"]');
        if (selectedBtn && selectedBtn.dataset.freeText) {
          const input = selectedBtn.querySelector(".q-free-input");
          const val = (input && input.value || "").trim();
          if (!val) {
            alert("Введи свой вариант в поле перед отправкой");
            return;
          }
          freeText = val;
        }
      }
      qConfirm.disabled = true;
      qConfirm.textContent = "…";
      // Anti-flicker: помечаем карточку как «отправляется» прямо в DOM, чтобы visual feedback
      // был мгновенный (зелёный фон), а не моргал между «выбранная» и «answered».
      const submittingCard = e.target.closest(".q-card");
      if (submittingCard) submittingCard.classList.add("submitting");
      try {
        const body = { optionIndex: sel.idx };
        if (freeText) body.freeText = freeText;
        const res = await fetch("/api/session/" + sid + "/answer-question", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
        if (!res.ok) {
          const err = await res.json().catch(() => ({}));
          alert("Не удалось ответить: " + (err.error || res.status));
          qConfirm.disabled = false;
          qConfirm.textContent = "Отправить";
          if (submittingCard) submittingCard.classList.remove("submitting");
        } else {
          // Помечаем карточку как «в процессе подтверждения», чтобы refreshFeedPanel НЕ перерисовывал
          // до момента, когда answered=true появится в jsonl. Это устраняет мерцание.
          questionSubmitting.set(sid, sel.toolUseId);
          // Включаем fast-poll (раз в 300мс) чтобы answered=true подхватился быстрее.
          if (!questionFastPollTimers.has(sid)) {
            const timer = setInterval(() => refreshFeedPanel(sid), 300);
            questionFastPollTimers.set(sid, timer);
            // Авто-выключение через 8с на случай, если что-то застряло.
            setTimeout(() => {
              const t = questionFastPollTimers.get(sid);
              if (t) { clearInterval(t); questionFastPollTimers.delete(sid); }
              questionSubmitting.delete(sid);
            }, 8000);
          }
        }
      } catch (err) {
        alert("Сеть: " + err);
        qConfirm.disabled = false;
        qConfirm.textContent = "Отправить";
        if (submittingCard) submittingCard.classList.remove("submitting");
      }
      return;
    }
    const qCancel = e.target.closest("button.q-cancel");
    if (qCancel) {
      e.preventDefault();
      questionSelections.delete(sid);
      questionFreeTexts.delete(sid);
      const p = panels.get(sid);
      if (p) applyQuestionSelection(p, sid);
      return;
    }
    // Multi-tab: raw-key buttons (стрелки/Enter/Esc)
    const qRawKey = e.target.closest("button.q-rawkey");
    if (qRawKey) {
      e.preventDefault();
      const key = qRawKey.dataset.key;
      if (!key) return;
      qRawKey.disabled = true;
      try {
        const r = await fetch("/api/session/" + sid + "/send-raw-key", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ key }),
        });
        if (!r.ok) {
          const err = await r.json().catch(() => ({}));
          alert("Не удалось: " + (err.error || r.status));
        }
      } catch (err) {
        alert("Сеть: " + err);
      }
      setTimeout(() => { qRawKey.disabled = false; }, 250);
      return;
    }
    // Multi-tab: «Печать» — отправить текст из input в TUI
    const qTextSend = e.target.closest("button.q-text-send");
    if (qTextSend) {
      e.preventDefault();
      const card = qTextSend.closest(".q-card");
      const input = card?.querySelector(".q-text-input");
      const text = (input && input.value || "").trim();
      if (!text) { input?.focus(); return; }
      qTextSend.disabled = true;
      try {
        const r = await fetch("/api/session/" + sid + "/type-text", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text }),
        });
        if (!r.ok) {
          const err = await r.json().catch(() => ({}));
          alert("Не удалось: " + (err.error || r.status));
        } else {
          input.value = "";
        }
      } catch (err) {
        alert("Сеть: " + err);
      }
      setTimeout(() => { qTextSend.disabled = false; }, 250);
      return;
    }
    const copyBtn = e.target.closest(".copy-btn, .link-copy");
    if (copyBtn) {
      e.preventDefault();
      e.stopPropagation();
      try {
        await navigator.clipboard.writeText(decodeURIComponent(copyBtn.dataset.copy));
        const origHTML = copyBtn.innerHTML;
        copyBtn.innerHTML = checkIcon;
        copyBtn.classList.add("copied");
        setTimeout(() => {
          copyBtn.innerHTML = origHTML;
          copyBtn.classList.remove("copied");
        }, 1300);
      } catch (err) { console.error("copy failed:", err); }
      return;
    }
    const fileLink = e.target.closest("a.file-link");
    if (fileLink) {
      e.preventDefault();
      const url = fileLink.getAttribute("href");
      const fname = decodeURIComponent(url.split("/").pop());
      try {
        const res = await fetch(url, { credentials: "include" });
        if (!res.ok) { alert("Не удалось загрузить файл (" + res.status + ")"); return; }
        const blob = await res.blob();
        const file = new File([blob], fname, { type: blob.type });
        // iOS: prefer native share sheet (opens Files / Pages / etc)
        if (navigator.canShare && navigator.canShare({ files: [file] })) {
          try { await navigator.share({ files: [file], title: fname }); return; } catch (e) { if (e.name === "AbortError") return; }
        }
        // Fallback: classic blob download
        const blobUrl = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = blobUrl;
        a.download = fname;
        a.target = "_self";
        document.body.appendChild(a);
        a.click();
        setTimeout(() => { URL.revokeObjectURL(blobUrl); a.remove(); }, 2000);
      } catch (err) { alert("Ошибка: " + err.message); }
      return;
    }
    const folderBtn = e.target.closest(".folder-open-btn");
    if (folderBtn) {
      e.preventDefault();
      e.stopPropagation();
      const origHTML = folderBtn.innerHTML;
      const origTitle = folderBtn.title;
      folderBtn.classList.add("opening");
      try {
        let pathToOpen = folderBtn.dataset.path ? decodeURIComponent(folderBtn.dataset.path) : "";
        if (!pathToOpen && folderBtn.dataset.find) {
          // Bare-имя файла → ищем через Spotlight
          const name = decodeURIComponent(folderBtn.dataset.find);
          folderBtn.title = "Ищу...";
          const fr = await fetch("/api/find-by-name", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ name }),
          });
          const fd = await fr.json().catch(() => ({}));
          if (fd.matches && fd.matches.length > 0) {
            pathToOpen = fd.matches[0];
          } else {
            folderBtn.innerHTML = '?';
            folderBtn.title = "Файл не найден на диске";
            setTimeout(() => { folderBtn.innerHTML = origHTML; folderBtn.title = origTitle; }, 2500);
            folderBtn.classList.remove("opening");
            return;
          }
        }
        const r = await revealPath(pathToOpen);
        if (r?.error) {
          folderBtn.innerHTML = '!';
          folderBtn.title = r.error;
          setTimeout(() => { folderBtn.innerHTML = origHTML; folderBtn.title = origTitle; }, 2000);
          // Явный alert — hover-tooltip не работает на iPhone/PWA, юзер видит "!" и не понимает почему.
          alert("Не удалось открыть: " + pathToOpen + " — Причина: " + r.error);
        } else {
          folderBtn.classList.add("opened");
          setTimeout(() => folderBtn.classList.remove("opened"), 1300);
        }
      } catch (err) { console.error("folder-btn failed:", err); }
      folderBtn.classList.remove("opening");
      return;
    }
    const inlineCode = e.target.closest("code.inline-code");
    if (inlineCode) {
      try {
        await navigator.clipboard.writeText(inlineCode.textContent);
        inlineCode.classList.add("copied");
        setTimeout(() => inlineCode.classList.remove("copied"), 1300);
      } catch (err) { console.error("copy failed:", err); }
    }
  });

  // Swap mic ↔ send button based on textarea content (Telegram-style)
  const micBtnEl = el.querySelector(".mic-btn");
  const sendBtnEl = el.querySelector(".send-btn");
  const updateSendMic = () => {
    const hasText = el.querySelector("textarea").value.trim().length > 0;
    const p2 = panels.get(sid);
    const hasAtts = p2 && p2.attachments && p2.attachments.length > 0;
    const showSend = hasText || hasAtts;
    micBtnEl.style.display = showSend ? "none" : "";
    sendBtnEl.style.display = showSend ? "" : "none";
  };
  el.querySelector("textarea").addEventListener("input", updateSendMic);

  el.querySelector(".close-btn").addEventListener("click", () => closePanel(sid));
  el.querySelector(".focus-btn").addEventListener("click", () => focusWindow(sid));
  el.querySelector(".agent-btn").addEventListener("click", () => openAgentMenu(sid, el));
  el.querySelector(".model-btn").addEventListener("click", (e) => {
    e.stopPropagation();
    openModelMenu(sid, el);
  });
  el.querySelector(".title-block").addEventListener("click", () => {
    openRenameModal(sid);
  });
  el.querySelector(".interrupt-btn").addEventListener("click", async () => {
    const btn = el.querySelector(".interrupt-btn");
    btn.disabled = true;
    const origText = btn.textContent;
    btn.textContent = "…";
    try {
      const res = await fetch("/api/session/" + sid + "/interrupt", { method: "POST" });
      const data = await res.json();
      if (data.error) alert("Ошибка прерывания: " + data.error);
    } catch (e2) { alert("Ошибка: " + e2); }
    setTimeout(() => { btn.disabled = false; btn.textContent = origText; }, 1500);
  });
  el.querySelector(".send-btn").addEventListener("click", () => sendInPanel(sid));
  // Slash-command автодополнение — меню всплывает над textarea при вводе "/" в начале.
  const composerWrap = el.querySelector(".composer-wrap");
  const cmdMenu = document.createElement("div");
  cmdMenu.className = "cmd-menu";
  composerWrap.appendChild(cmdMenu);
  let cmdState = { visible: false, items: [], active: 0 };
  function cmdFilter() {
    const v = el.querySelector("textarea").value;
    if (!v.startsWith("/") || v.includes(" ") || v.includes("\\n")) return null;
    return v.slice(1).toLowerCase();
  }
  function cmdRender() {
    if (!cmdState.visible) { cmdMenu.classList.remove("show"); return; }
    cmdMenu.innerHTML = cmdState.items.map((c, i) =>
      \`<div class="cmd-item \${i === cmdState.active ? 'active' : ''}" data-cmd="\${c.name}">
        <div class="cmd-name">\${c.name}</div>
        <div class="cmd-desc">\${escapeHtml(c.desc)}</div>
      </div>\`
    ).join("");
    cmdMenu.classList.add("show");
    cmdMenu.querySelectorAll(".cmd-item").forEach(itemEl => {
      itemEl.addEventListener("mousedown", (e) => {
        e.preventDefault();
        cmdSelect(itemEl.dataset.cmd);
      });
    });
    const activeEl = cmdMenu.querySelector(".cmd-item.active");
    if (activeEl) activeEl.scrollIntoView({ block: "nearest" });
  }
  function cmdSelect(name) {
    const ta = el.querySelector("textarea");
    ta.value = name + " ";
    cmdState.visible = false;
    cmdRender();
    ta.focus();
    ta.dispatchEvent(new Event("input"));
  }
  function cmdUpdate() {
    const f = cmdFilter();
    if (f === null) { cmdState.visible = false; cmdRender(); return; }
    const matches = SLASH_COMMANDS.filter(c => c.name.slice(1).toLowerCase().startsWith(f));
    if (matches.length === 0) { cmdState.visible = false; cmdRender(); return; }
    cmdState.items = matches;
    if (cmdState.active >= matches.length) cmdState.active = 0;
    cmdState.visible = true;
    cmdRender();
  }
  el.querySelector("textarea").addEventListener("input", () => { cmdState.active = 0; cmdUpdate(); });
  el.querySelector("textarea").addEventListener("blur", () => {
    setTimeout(() => { cmdState.visible = false; cmdRender(); }, 150);
  });
  el.querySelector("textarea").addEventListener("keydown", (e) => {
    if (!cmdState.visible) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      cmdState.active = (cmdState.active + 1) % cmdState.items.length;
      cmdRender();
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      cmdState.active = (cmdState.active - 1 + cmdState.items.length) % cmdState.items.length;
      cmdRender();
    } else if (e.key === "Enter" || e.key === "Tab") {
      e.preventDefault();
      e.stopImmediatePropagation();
      cmdSelect(cmdState.items[cmdState.active].name);
    } else if (e.key === "Escape") {
      e.preventDefault();
      cmdState.visible = false;
      cmdRender();
    }
  });

  el.querySelector("textarea").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      sendInPanel(sid);
    }
  });
  // Auto-grow textarea up to max-height as content fills (Telegram-style)
  const taEl = el.querySelector("textarea");
  const baseHeight = 40;
  const autoResize = () => {
    taEl.style.height = baseHeight + "px";
    const sh = taEl.scrollHeight;
    if (sh > baseHeight) {
      taEl.style.height = Math.min(sh, window.innerHeight * 0.5) + "px";
    }
  };
  taEl.addEventListener("input", autoResize);

  // Attachment handling: drag-drop on panel, file picker via 📎, paste images
  const attachments = []; // [{ path, name }]
  const attachBar = el.querySelector(".attachments");
  const fileInput = el.querySelector(".file-input");
  const attachBtn = el.querySelector(".attach-btn");
  const textarea = el.querySelector("textarea");

  function renderAttachments() {
    if (attachments.length === 0) {
      attachBar.style.display = "none";
      attachBar.innerHTML = "";
      updateSendMic();
      return;
    }
    attachBar.style.display = "";
    attachBar.innerHTML = attachments.map((a, i) =>
      \`<span class="chip" data-i="\${i}">📎 \${escapeHtml(a.name)}<button class="chip-remove" data-i="\${i}">×</button></span>\`
    ).join("");
    for (const btn of attachBar.querySelectorAll(".chip-remove")) {
      btn.addEventListener("click", () => {
        attachments.splice(+btn.dataset.i, 1);
        renderAttachments();
      });
    }
    updateSendMic();
  }

  async function uploadFiles(files) {
    for (const file of files) {
      const fd = new FormData();
      fd.append("file", file);
      try {
        const res = await fetch("/api/upload", { method: "POST", body: fd });
        const data = await res.json();
        if (data.path) {
          attachments.push({ path: data.path, name: data.name || file.name });
        }
      } catch (e) { console.error(e); }
    }
    renderAttachments();
  }

  // Voice recording → whisper transcription
  const micBtn = el.querySelector(".mic-btn");
  // v1.0.70: state теперь чисто через classList (idle/recording/transcribing) —
  // innerHTML НЕ трогаем, иначе теряется rec-waves overlay в DOM. Все три иконки
  // (mic-icon, mic-spin, rec-waves) статично в разметке кнопки, opacity фейдится через CSS.
  let mediaRecorder = null;
  let recordedChunks = [];
  let audioContext = null;
  let levelRaf = 0;
  let peakLevel = 0;
  function pickMimeType() {
    const candidates = [
      "audio/webm;codecs=opus",
      "audio/webm",
      "audio/ogg;codecs=opus",
      "audio/mp4",
    ];
    for (const t of candidates) {
      if (window.MediaRecorder && MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(t)) return t;
    }
    return "";
  }
  async function startRecording() {
    try {
      // Try to pick MacBook built-in mic explicitly (bypass "default" device routing)
      let macMicId = "";
      try {
        // First request a basic stream to unlock device labels
        const probeStream = await navigator.mediaDevices.getUserMedia({ audio: true });
        probeStream.getTracks().forEach(t => t.stop());
        const devices = await navigator.mediaDevices.enumerateDevices();
        const mac = devices.find(d => d.kind === "audioinput" && /macbook|built[-\\s]?in/i.test(d.label));
        if (mac) macMicId = mac.deviceId;
      } catch {}
      const constraints = macMicId
        ? { audio: { deviceId: { exact: macMicId } } }
        : { audio: true };
      const stream = await navigator.mediaDevices.getUserMedia(constraints);
      recordedChunks = [];
      peakLevel = 0;
      const tracks = stream.getAudioTracks();
      const trackInfo = tracks.map(t => t.label + " (muted=" + t.muted + ", enabled=" + t.enabled + ")").join("; ");
      console.log("[mic] active tracks:", trackInfo);
      // Не пишем в micBtn.title — при наведении курсором выскакивала бесячая
      // подсказка «Захвачено: MacBook Air Microphone (muted=false, enabled=true)».
      // trackInfo остаётся в console.log для отладки, если понадобится.
      const mimeType = pickMimeType();
      const blobType = mimeType.split(";")[0] || "audio/webm";
      mediaRecorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
      mediaRecorder.ondataavailable = (e) => { if (e.data.size > 0) recordedChunks.push(e.data); };
      mediaRecorder.onstop = async () => {
        stream.getTracks().forEach(t => t.stop());
        if (audioContext) { try { audioContext.close(); } catch {} audioContext = null; }
        if (levelRaf) { cancelAnimationFrame(levelRaf); levelRaf = 0; }
        micBtn.style.boxShadow = "";
        const blob = new Blob(recordedChunks, { type: blobType });
        if (blob.size < 500 || peakLevel < 8) {
          micBtn.classList.remove("recording");
          alert("Запись пустая (peak " + peakLevel.toFixed(0) + "/255).\\nЗахваченное устройство: " + trackInfo + "\\n\\nЕсли тут не «Микрофон MacBook Air» — Chrome зацепился не туда. Проверь chrome://settings/content/microphone.");
          return;
        }
        micBtn.classList.remove("recording");
        micBtn.classList.add("transcribing");
        const fd = new FormData();
        fd.append("audio", blob, "voice." + (mimeType.includes("mp4") ? "mp4" : "webm"));
        try {
          const res = await fetch("/api/transcribe", { method: "POST", body: fd });
          const data = await res.json();
          if (data.text) {
            const cur = textarea.value;
            textarea.value = cur ? cur + (cur.endsWith(" ") || cur.endsWith("\\n") ? "" : " ") + data.text : data.text;
            autoResize();
            updateSendMic();
            textarea.focus();
          } else {
            alert("Не удалось расшифровать: " + (data.error || "?"));
          }
        } catch (e2) {
          alert("Ошибка транскрипции: " + e2);
        } finally {
          micBtn.classList.remove("transcribing");
        }
      };
      // Note: AudioContext + analyser on the same MediaStream can interfere with MediaRecorder
      // in Safari (and sometimes Chrome). Disabled for now — diagnose mic via server-side check.
      peakLevel = 999; // skip "empty recording" guard below; let whisper decide
      mediaRecorder.start(250); // emit chunks every 250ms to guarantee data flow
      micBtn.classList.add("recording");
    } catch (e) {
      alert("Не получилось включить микрофон: " + e);
    }
  }
  function stopRecording() {
    if (mediaRecorder && mediaRecorder.state !== "inactive") mediaRecorder.stop();
  }
  micBtn.addEventListener("click", () => {
    if (micBtn.classList.contains("recording")) stopRecording();
    else if (!micBtn.classList.contains("transcribing")) startRecording();
  });

  attachBtn.addEventListener("click", () => fileInput.click());
  fileInput.addEventListener("change", () => {
    if (fileInput.files && fileInput.files.length) uploadFiles(Array.from(fileInput.files));
    fileInput.value = "";
  });

  // dragover ставит .drag-over ТОЛЬКО для drag'а файлов из ОС. Иначе при перетаскивании
  // самих панелей (или текста) выскакивает голубая пунктирная обводка — это раздражает.
  el.addEventListener("dragover", (e) => {
    const isFile = e.dataTransfer && Array.from(e.dataTransfer.types || []).includes("Files");
    if (!isFile) return;
    e.preventDefault();
    el.classList.add("drag-over");
  });
  el.addEventListener("dragleave", (e) => {
    if (e.target === el) el.classList.remove("drag-over");
  });
  el.addEventListener("drop", (e) => {
    e.preventDefault();
    el.classList.remove("drag-over");
    if (e.dataTransfer.files && e.dataTransfer.files.length) {
      uploadFiles(Array.from(e.dataTransfer.files));
    }
  });
  textarea.addEventListener("paste", (e) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    const files = [];
    for (const item of items) {
      if (item.kind === "file") {
        const f = item.getAsFile();
        if (f) files.push(f);
      }
    }
    if (files.length) {
      e.preventDefault();
      uploadFiles(files);
    }
  });

  const interval = setInterval(() => refreshFeedPanel(sid), 1500);
  const mirrorInterval = setInterval(() => refreshTuiMirror(sid), 1000);
  panels.set(sid, { el, pollInterval: interval, mirrorInterval, attachments });
  updateWelcome();
  updatePanelHeader(sid);
  setupPanelDrag(el, sid);
  refreshFeedPanel(sid).then(() => {
    const feed = el.querySelector(".feed");
    feed.scrollTop = feed.scrollHeight;
    el.scrollIntoView({ behavior: "smooth", inline: "end", block: "nearest" });
    el.querySelector("textarea").focus();
  });
  // mark card as open
  const card = document.querySelector('.card[data-sid="' + sid + '"]');
  if (card) card.classList.add("open");
}

// Drag-and-drop reordering панелей (только на десктопе — на мобильном панель одна за раз).
function setupPanelDrag(panelEl, sid) {
  if (window.matchMedia("(max-width: 768px)").matches) return;
  const header = panelEl.querySelector(".panel-header");
  header.setAttribute("draggable", "true");
  header.addEventListener("dragstart", (e) => {
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/x-panel-sid", sid);
    panelEl.classList.add("dragging");
  });
  header.addEventListener("dragend", () => {
    panelEl.classList.remove("dragging");
    document.querySelectorAll(".panel.drag-over-left, .panel.drag-over-right").forEach(p =>
      p.classList.remove("drag-over-left", "drag-over-right"));
  });
  panelEl.addEventListener("dragover", (e) => {
    if (!e.dataTransfer.types.includes("text/x-panel-sid")) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    const rect = panelEl.getBoundingClientRect();
    const mid = rect.left + rect.width / 2;
    panelEl.classList.toggle("drag-over-left", e.clientX < mid);
    panelEl.classList.toggle("drag-over-right", e.clientX >= mid);
  });
  panelEl.addEventListener("dragleave", () => {
    panelEl.classList.remove("drag-over-left", "drag-over-right");
  });
  panelEl.addEventListener("drop", (e) => {
    e.preventDefault();
    const draggedSid = e.dataTransfer.getData("text/x-panel-sid");
    panelEl.classList.remove("drag-over-left", "drag-over-right");
    if (!draggedSid || draggedSid === sid) return;
    const draggedEl = panels.get(draggedSid)?.el;
    if (!draggedEl) return;
    const rect = panelEl.getBoundingClientRect();
    const mid = rect.left + rect.width / 2;
    const container = document.getElementById("panels");
    if (e.clientX < mid) container.insertBefore(draggedEl, panelEl);
    else container.insertBefore(draggedEl, panelEl.nextSibling);
  });
}

function closePanel(sid) {
  const p = panels.get(sid);
  if (!p) return;
  if (p.el.querySelector(".agent-menu")) dismissAgentMenu?.();
  clearInterval(p.pollInterval);
  if (p.mirrorInterval) clearInterval(p.mirrorInterval);
  p.el.remove();
  panels.delete(sid);
  const card = document.querySelector('.card[data-sid="' + sid + '"]');
  if (card) card.classList.remove("open");
  updateWelcome();
}

async function focusWindow(sid) {
  const p = panels.get(sid);
  const res = await fetch("/api/session/" + sid + "/focus", { method: "POST" });
  const data = await res.json().catch(() => ({}));
  const err = p.el.querySelector(".send-error");
  if (data.terminal === "none") {
    err.textContent = "Окно не найдено (закрыто?)";
  } else {
    err.textContent = "";
  }
}

async function revealPath(path) {
  try {
    const res = await fetch("/api/open-path", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path }) });
    return await res.json().catch(() => ({}));
  } catch (e) {
    return { error: e.message || String(e) };
  }
}

async function sendInPanel(sid) {
  const p = panels.get(sid);
  if (!p) return;
  const input = p.el.querySelector("textarea");
  const userText = input.value.trim();
  const atts = p.attachments || [];
  if (!userText && atts.length === 0) return;
  // Compose final text: prepend @<path> references for each attachment
  const attRefs = atts.map(a => "@" + a.path).join(" ");
  const text = attRefs && userText ? attRefs + " " + userText : (attRefs || userText);
  const btn = p.el.querySelector(".send-btn");
  const errEl = p.el.querySelector(".send-error");
  const hintEl = p.el.querySelector(".send-hint");
  btn.disabled = true;
  errEl.textContent = "";
  hintEl.style.display = "none";
  try {
    const res = await fetch("/api/session/" + sid + "/send", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text }),
    });
    const data = await res.json();
    if (!res.ok || data.terminal === "none") {
      errEl.textContent = data.error || "Не удалось отправить";
    } else if (data.submit === "stuck") {
      // Текст вставился во вкладку, но Enter не сработал даже после дожима.
      // Раньше это выглядело как молча проглоченное сообщение: в дашборде оно
      // уходило из поля, а в iTerm висело в строке ввода. Теперь говорим прямо.
      errEl.textContent = "Текст вставлен в терминал, но не отправился — дожми Enter в iTerm";
      hintEl.style.display = "none";
    } else {
      // Без всплывающей подсказки об отправке — статус виден через индикатор в шапке.
      hintEl.style.display = "none";
      input.value = "";
      input.style.height = "";  // reset to base height
      const panel = panels.get(sid);
      if (panel) {
        const m = panel.el.querySelector(".mic-btn");
        const s = panel.el.querySelector(".send-btn");
        if (m) m.style.display = "";
        if (s) s.style.display = "none";
      }
      atts.length = 0;
      const attBar = p.el.querySelector(".attachments");
      attBar.style.display = "none";
      attBar.innerHTML = "";
      setTimeout(() => refreshFeedPanel(sid), 500);
    }
  } catch (e) {
    errEl.textContent = String(e);
  } finally {
    btn.disabled = false;
  }
}

// Watchdog: если SSE молчит > 8 сек (нормально шлёт раз в 2 сек + heartbeat) — реконнект.
// Это спасает iOS Safari PWA в фоне, где EventSource тихо умирает без events onerror.
let sseLastEventAt = 0;
let sseWatchdog = null;
function connect() {
  const es = new EventSource("/api/stream");
  sseLastEventAt = Date.now();
  if (sseWatchdog) clearInterval(sseWatchdog);
  sseWatchdog = setInterval(() => {
    if (Date.now() - sseLastEventAt > 8000) {
      console.warn("[sse] silence > 8s — reconnecting");
      try { es.close(); } catch {}
      clearInterval(sseWatchdog);
      sseWatchdog = null;
      setTimeout(connect, 500);
    }
  }, 3000);
  es.onmessage = (e) => {
    sseLastEventAt = Date.now();
    if (e.data === "ping") return;  // heartbeat
    try { render(JSON.parse(e.data)); } catch {}
  };
  es.onerror = () => {
    document.getElementById("meta").textContent = "соединение разорвано — переподключаюсь…";
    try { es.close(); } catch {}
    if (sseWatchdog) { clearInterval(sseWatchdog); sseWatchdog = null; }
    // Probe via fetch — if cookie протухла, патченный window.fetch перенаправит на /login.
    fetch("/api/sessions").then(r => { if (r.ok) setTimeout(connect, 2000); }).catch(() => setTimeout(connect, 2000));
  };
}
connect();

// Подгружаем кто текущий юзер и есть ли у него ограничения. Restricted-юзеры (с
// allowedSessionTitles в auth.json) не должны видеть кнопку «+ Новая сессия» и
// прочие admin-элементы. Если запрос упал — оставляем как admin (UX-fallback).
fetch("/api/me").then(r => r.ok ? r.json() : null).then(me => {
  if (me?.isRestricted) document.body.classList.add("restricted-user");
}).catch(() => {});

// === Update overlay polling ===
// Каждую секунду спрашиваем /api/update-status. Когда phase !== "idle" — показываем overlay.
// Когда phase === "done" и percent === 100 — авто-reload страницы через ~1.5 сек.
const updOverlay = document.getElementById("upd-overlay");
const updBar = document.getElementById("upd-bar");
const updPercent = document.getElementById("upd-percent");
let updReloadScheduled = false;
async function pollUpdateStatus() {
  try {
    const r = await fetch("/api/update-status", { cache: "no-store" });
    if (!r.ok) return;
    const s = await r.json();
    if (s.phase === "idle" || s.phase == null) {
      updOverlay.style.display = "none";
      updReloadScheduled = false;
      return;
    }
    updOverlay.style.display = "flex";
    const p = Math.max(0, Math.min(100, Number(s.percent) || 0));
    updBar.style.width = p + "%";
    updPercent.textContent = p + "%";
    if (s.phase === "done" && p >= 100 && !updReloadScheduled) {
      updReloadScheduled = true;
      setTimeout(() => location.reload(), 1500);
    }
  } catch {}
}
pollUpdateStatus();
setInterval(pollUpdateStatus, 1000);

// === Архив сессий (Claude.app + старые CLI) — lazy load по клику ===
const archiveToggle = document.getElementById("archive-toggle");
const archiveListEl = document.getElementById("archive-list");
const archiveSearchWrap = document.getElementById("archive-search-wrap");
const archiveSearchInput = document.getElementById("archive-search");
let archiveLoaded = false;
let archiveData = [];
const ARCHIVE_LABEL = "Сессии из Claude.app";
function renderArchive(items) {
  if (items.length === 0) {
    archiveListEl.innerHTML = '<div class="archive-empty">нет совпадений</div>';
    return;
  }
  archiveListEl.innerHTML = items.map(s => {
    const titleHtml = s.title
      ? '<div class="archive-item-title">' + escapeHtml(s.title) + '</div>'
      : '<div class="archive-item-title">без названия · <span class="archive-item-sid">' + escapeHtml(s.sid.slice(0, 8)) + '</span></div>';
    const previewHtml = s.preview
      ? '<div class="archive-item-preview">' + escapeHtml(s.preview) + '</div>'
      : '';
    return '<div class="archive-item">' +
      '<div class="archive-item-info">' +
      titleHtml +
      '<div class="archive-item-cwd">' + escapeHtml(s.cwdLabel || s.cwd || "") + '</div>' +
      previewHtml +
      '<div class="archive-item-meta">' + escapeHtml(s.lastActivityRel || "") + '</div>' +
      '</div>' +
      '<button class="resume-btn" data-sid="' + escapeHtml(s.sid) + '" data-cwd="' + escapeHtml(s.cwd || "") + '" data-title="' + escapeHtml(s.title || "") + '">▶ Resume</button>' +
      '</div>';
  }).join("");
  for (const btn of archiveListEl.querySelectorAll(".resume-btn")) {
    btn.addEventListener("click", async () => {
      btn.disabled = true;
      const origText = btn.textContent;
      btn.textContent = "⏳…";
      try {
        const res = await fetch("/api/restore", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ sessionId: btn.dataset.sid, cwd: btn.dataset.cwd, title: btn.dataset.title || "" }),
        });
        const d = await res.json().catch(() => ({}));
        if (res.ok) {
          btn.textContent = "✓ Открываю…";
          setTimeout(() => { btn.textContent = origText; btn.disabled = false; }, 4000);
        } else {
          btn.textContent = "✗ " + (d.error || "ошибка");
          setTimeout(() => { btn.textContent = origText; btn.disabled = false; }, 4000);
        }
      } catch (e) {
        btn.textContent = "✗ " + (e.message || e);
        setTimeout(() => { btn.textContent = origText; btn.disabled = false; }, 4000);
      }
    });
  }
}
function filterArchive(query) {
  const q = query.trim().toLowerCase();
  if (!q) { renderArchive(archiveData); return; }
  const filtered = archiveData.filter(s => {
    return (s.title || "").toLowerCase().includes(q)
      || (s.cwdLabel || "").toLowerCase().includes(q)
      || (s.cwd || "").toLowerCase().includes(q)
      || (s.preview || "").toLowerCase().includes(q)
      || s.sid.toLowerCase().includes(q);
  });
  renderArchive(filtered);
}
async function loadArchive() {
  archiveToggle.textContent = "загружаю…";
  try {
    const r = await fetch("/api/archived-sessions");
    const list = await r.json();
    if (!Array.isArray(list)) throw new Error("bad response");
    archiveData = list;
    renderArchive(list);
    archiveListEl.classList.add("open");
    if (list.length > 0) archiveSearchWrap.classList.add("open");
    archiveToggle.textContent = ARCHIVE_LABEL + " (" + list.length + ") — скрыть";
    archiveLoaded = true;
  } catch (e) {
    archiveToggle.textContent = ARCHIVE_LABEL + " (ошибка загрузки)";
    setTimeout(() => { archiveToggle.textContent = ARCHIVE_LABEL; }, 3000);
  }
}
archiveToggle.addEventListener("click", () => {
  if (!archiveLoaded) { loadArchive(); return; }
  const shown = archiveListEl.classList.contains("open");
  if (shown) {
    archiveListEl.classList.remove("open");
    archiveSearchWrap.classList.remove("open");
    archiveToggle.textContent = ARCHIVE_LABEL;
  } else {
    archiveListEl.classList.add("open");
    if (archiveData.length > 0) archiveSearchWrap.classList.add("open");
    archiveToggle.textContent = ARCHIVE_LABEL + " (" + archiveData.length + ") — скрыть";
  }
});
archiveSearchInput.addEventListener("input", (e) => filterArchive(e.target.value));

// === Connection health monitor ===
// Каждые 10 сек дёргает /api/health (без авторизации, дешёвый ping). По коду ответа определяет
// конкретную причину и показывает баннер. Без этого, при разрыве Mac-VPS туннеля, дашборд просто молчит.
const connModal = document.getElementById("conn-modal");
const connIcon = document.getElementById("conn-icon");
const connTitle = document.getElementById("conn-title");
const connDetail = document.getElementById("conn-detail");
const connRetry = document.getElementById("conn-retry");
const ICON_OFFLINE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><line x1="1" y1="1" x2="23" y2="23"/><path d="M16.72 11.06A10.94 10.94 0 0 1 19 12.55"/><path d="M5 12.55a10.94 10.94 0 0 1 5.17-2.39"/><path d="M10.71 5.05A16 16 0 0 1 22.58 9"/><path d="M1.42 9a15.91 15.91 0 0 1 4.7-2.88"/><path d="M8.53 16.11a6 6 0 0 1 6.95 0"/><line x1="12" y1="20" x2="12.01" y2="20"/></svg>';
const ICON_TUNNEL = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="2" width="20" height="8" rx="2"/><rect x="2" y="14" width="20" height="8" rx="2"/><line x1="6" y1="6" x2="6.01" y2="6"/><line x1="6" y1="18" x2="6.01" y2="18"/><path d="M12 10v4"/></svg>';
const ICON_SERVER = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="2" width="20" height="8" rx="2"/><rect x="2" y="14" width="20" height="8" rx="2"/><line x1="6" y1="6" x2="6.01" y2="6"/><line x1="6" y1="18" x2="6.01" y2="18"/></svg>';
let lastConnError = null;
function showConn(level, title, detail, iconKey) {
  const key = title + "|" + detail;
  if (lastConnError === key) return;
  lastConnError = key;
  connModal.className = "conn-modal" + (level === "warn" ? " warn" : "");
  connTitle.textContent = title;
  connDetail.textContent = detail;
  connIcon.innerHTML = iconKey === "tunnel" ? ICON_TUNNEL : iconKey === "server" ? ICON_SERVER : ICON_OFFLINE;
  connModal.style.display = "flex";
}
function hideConn() {
  if (lastConnError === null) return;
  lastConnError = null;
  connModal.style.display = "none";
}
connRetry.addEventListener("click", () => {
  connRetry.disabled = true;
  connRetry.textContent = "Проверяю…";
  checkHealth().finally(() => {
    setTimeout(() => { connRetry.disabled = false; connRetry.textContent = "Повторить"; }, 800);
  });
});
async function hasExternalNet() {
  // Пробуем достучаться до Cloudflare 1.1.1.1 — если сеть на устройстве вообще есть, fetch ляжет в opaque success.
  try {
    await fetch("https://1.1.1.1/cdn-cgi/trace", { mode: "no-cors", cache: "no-store", signal: AbortSignal.timeout(4000) });
    return true;
  } catch {
    return false;
  }
}
async function checkHealth() {
  try {
    const res = await fetch("/api/health", { cache: "no-store", signal: AbortSignal.timeout(8000) });
    if (res.ok) { hideConn(); return; }
    if (res.status === 502 || res.status === 503 || res.status === 504) {
      showConn("err",
        "Туннель Mac→VPS упал",
        "VPS на связи, но дашборд-сервер на твоём Mac не отвечает. Watchdog пытается восстановить, обычно 1-3 минуты.",
        "tunnel");
    } else if (res.status >= 500) {
      showConn("err", "Серверная ошибка дашборда", "Status " + res.status + ". Сервер перезапускается.", "server");
    } else {
      hideConn();
    }
  } catch (e) {
    const netOk = await hasExternalNet();
    if (netOk) {
      showConn("err",
        "Сервер дашборда недоступен",
        "Интернет на устройстве работает, но VPS дашборда не отвечает. Скорее всего проблема у хостинг-провайдера VPS — подожди пару минут.",
        "server");
    } else {
      showConn("err",
        "Нет интернета на устройстве",
        "Не достучаться ни до VPS, ни до Cloudflare. Проверь Wi-Fi/VPN.",
        "offline");
    }
  }
}
setInterval(checkHealth, 10000);
checkHealth();

// === Update check ===
const updateBtn = document.getElementById("update-btn");
const updateModal = document.getElementById("update-modal");
async function checkUpdate() {
  try {
    const res = await fetch("/api/update-info", { cache: "no-store" });
    if (!res.ok) return;
    const info = await res.json();
    updateBtn.dataset.info = JSON.stringify(info);
    const updState = document.getElementById("updates-state");
    if (updState) {
      const ver = info.local || "?";
      updState.innerHTML = info.available
        ? "v" + ver + ' <span class="green-dot"></span>'
        : "v" + ver;
    }
    const dots = ["menu-dot", "settings-dot", "updates-dot"];
    dots.forEach(id => {
      const el = document.getElementById(id);
      if (el) el.style.display = info.available ? "inline-block" : "none";
    });
  } catch {}
}
setInterval(checkUpdate, 5 * 60 * 1000); // каждые 5 мин
checkUpdate();
updateBtn.addEventListener("click", () => {
  const info = JSON.parse(updateBtn.dataset.info || "{}");
  document.getElementById("upd-local").textContent = info.local || "?";
  document.getElementById("upd-remote").textContent = info.remote || "?";
  document.getElementById("upd-date").textContent = info.date ? "(" + info.date + ")" : "";
  const ul = document.getElementById("upd-notes");
  const applyBtn = document.getElementById("upd-apply");
  const cancelBtn = document.getElementById("upd-cancel");
  if (info.available) {
    document.querySelector("#update-modal h2").textContent = "Доступно обновление";
    const titleEl = document.querySelector("#update-modal .update-notes-title");
    document.querySelector("#update-modal .update-versions").style.display = "";
    // Накопленный changelog: показываем все пропущенные версии (info.releases — массив).
    // Fallback на info.notes если releases пустой (старый клиент или одна версия).
    const releases = Array.isArray(info.releases) ? info.releases : [];
    if (releases.length > 1) {
      titleEl.textContent = "Изменения за пропущенные релизы (" + releases.length + "):";
      ul.innerHTML = releases.map(r => {
        const notes = (r.notes || []).map(n => "<li>" + escapeHtml(n) + "</li>").join("");
        return '<li class="upd-version-block"><strong>v' + escapeHtml(r.version) + '</strong>' +
          (r.date ? ' <span class="upd-date">' + escapeHtml(r.date) + '</span>' : '') +
          '<ul class="upd-sub-notes">' + notes + '</ul></li>';
      }).join("");
    } else {
      titleEl.textContent = "Что нового:";
      const notes = releases.length === 1 ? releases[0].notes : info.notes;
      ul.innerHTML = (notes && notes.length ? notes : ["Без описания"]).map(n => "<li>" + escapeHtml(n) + "</li>").join("");
    }
    applyBtn.style.display = "";
    applyBtn.disabled = !info.canApply;
    applyBtn.textContent = info.canApply ? "Обновить сейчас" : "Авто-обновление недоступно";
    cancelBtn.textContent = "Позже";
  } else {
    document.querySelector("#update-modal h2").textContent = "Актуальная версия";
    document.querySelector("#update-modal .update-notes-title").textContent = "У вас стоит последняя версия v" + (info.local || "?") + ". Обновляться не нужно.";
    document.querySelector("#update-modal .update-versions").style.display = "none";
    ul.innerHTML = "";
    applyBtn.style.display = "none";
    cancelBtn.textContent = "OK";
  }
  updateModal.style.display = "flex";
});
document.getElementById("upd-cancel").addEventListener("click", () => updateModal.style.display = "none");
updateModal.addEventListener("click", (e) => { if (e.target === updateModal) updateModal.style.display = "none"; });
document.getElementById("upd-apply").addEventListener("click", async () => {
  const btn = document.getElementById("upd-apply");
  btn.disabled = true;
  btn.textContent = "Обновляю…";
  try {
    const res = await fetch("/api/update-apply", { method: "POST" });
    const data = await res.json();
    if (res.ok) {
      btn.textContent = "Готово, перезагружаю…";
      // Подождём пока сервер перезапустится и перезагрузим страницу
      setTimeout(() => location.reload(), 8000);
    } else {
      alert("Ошибка: " + (data.error || res.status));
      btn.disabled = false;
      btn.textContent = "Обновить сейчас";
    }
  } catch (e) {
    alert("Ошибка сети: " + e.message);
    btn.disabled = false;
    btn.textContent = "Обновить сейчас";
  }
});
// Register service worker for PWA installability + push notifications.
// Авто-обновление SW: при mismatch версии — unregister + сброс кэшей + reload.
// Это нужно для случаев когда Chrome/Safari PWA агрессивно держит старый SW и
// даже Cmd+Shift+R не помогает (PWA не открывает контекстное меню браузера).
const __SERVER_CACHE_VERSION = "${CACHE_VERSION}";
if ("serviceWorker" in navigator) {
  (async () => {
    try {
      const lastSeen = localStorage.getItem("cc-sw-version");
      const regs = await navigator.serviceWorker.getRegistrations();
      // Жёсткое сброс если: (а) lastSeen есть и не совпадает, ИЛИ
      // (б) lastSeen пустой, но SW уже зарегистрирован (значит он от старого кода без этой логики).
      const versionMismatch = lastSeen && lastSeen !== __SERVER_CACHE_VERSION;
      const firstTimeWithStaleSw = !lastSeen && regs.length > 0;
      if (versionMismatch || firstTimeWithStaleSw) {
        await Promise.all(regs.map(r => r.unregister()));
        const keys = await caches.keys();
        await Promise.all(keys.map(k => caches.delete(k)));
        localStorage.setItem("cc-sw-version", __SERVER_CACHE_VERSION);
        location.reload();
        return;
      }
      localStorage.setItem("cc-sw-version", __SERVER_CACHE_VERSION);
      navigator.serviceWorker.register("/sw.js").catch(() => {});
    } catch (e) {
      navigator.serviceWorker.register("/sw.js").catch(() => {});
    }
  })();
}

// === Push notifications subscribe flow ===
const pushBtn = document.getElementById("push-btn");
function urlBase64ToUint8Array(base64) {
  const padding = '='.repeat((4 - base64.length % 4) % 4);
  const b = (base64 + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(b);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}
async function updatePushBtnState() {
  const toggle = document.getElementById("notif-toggle");
  const notifItem = document.getElementById("settings-notifications");
  if (!("Notification" in window) || !("serviceWorker" in navigator) || !("PushManager" in window)) {
    if (notifItem) notifItem.style.display = "none";
    return;
  }
  const reg = await navigator.serviceWorker.ready.catch(() => null);
  if (!reg) { if (notifItem) notifItem.style.display = "none"; return; }
  const sub = await reg.pushManager.getSubscription();
  const granted = Notification.permission === "granted" && !!sub;
  if (toggle) toggle.classList.toggle("on", granted);
}
pushBtn.addEventListener("click", async () => {
  try {
    const reg = await navigator.serviceWorker.ready;
    const existing = await reg.pushManager.getSubscription();
    if (existing) {
      await fetch("/api/push/unsubscribe", { method: "POST", headers: {"content-type":"application/json"}, body: JSON.stringify({ endpoint: existing.endpoint }) });
      await existing.unsubscribe();
      await updatePushBtnState();
      return;
    }
    if (Notification.permission !== "granted") {
      const perm = await Notification.requestPermission();
      if (perm !== "granted") { alert("Разрешение не выдано"); return; }
    }
    const res = await fetch("/api/push/vapid-public-key");
    const { key } = await res.json();
    if (!key) { alert("VAPID-ключ не сконфигурирован на сервере"); return; }
    const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlBase64ToUint8Array(key) });
    await fetch("/api/push/subscribe", { method: "POST", headers: {"content-type":"application/json"}, body: JSON.stringify(sub.toJSON()) });
    await updatePushBtnState();
    alert("Уведомления включены");
  } catch (e) {
    alert("Не получилось: " + e.message);
  }
});
updatePushBtnState();
</script>
</body>
</html>`;

// === Web Push notifications ===
// Уведомления когда сессия Claude переходит в waiting (claude ждёт ответ пользователя).
// Подписки хранятся в ~/.cc-dashboard/push-subs.json, VAPID keys в ~/.cc-dashboard/vapid.json.
import webpush from "web-push";
const VAPID_FILE = join(homedir(), ".cc-dashboard", "vapid.json");
const PUSH_SUBS_FILE = join(homedir(), ".cc-dashboard", "push-subs.json");
let vapidKeys: { publicKey: string; privateKey: string; subject: string } | null = null;
try { vapidKeys = await Bun.file(VAPID_FILE).json(); webpush.setVapidDetails(vapidKeys.subject, vapidKeys.publicKey, vapidKeys.privateKey); }
catch { console.warn(`[push] ${VAPID_FILE} not found — push notifications disabled`); }

type PushSubscriptionJSON = { endpoint: string; keys: { p256dh: string; auth: string } };
let pushSubscriptions: PushSubscriptionJSON[] = [];
try { pushSubscriptions = await Bun.file(PUSH_SUBS_FILE).json(); } catch {}
async function savePushSubs() {
  await Bun.write(PUSH_SUBS_FILE, JSON.stringify(pushSubscriptions, null, 2));
}

// Track previous status per session — to detect transitions (e.g. thinking → waiting).
const prevStatusBySid = new Map<string, string>();

async function sendPushToAll(payload: { title: string; body: string; tag?: string }) {
  if (!vapidKeys || pushSubscriptions.length === 0) return;
  const data = JSON.stringify(payload);
  const dead: number[] = [];
  await Promise.all(pushSubscriptions.map(async (sub, i) => {
    try {
      await webpush.sendNotification(sub as any, data);
    } catch (e: any) {
      // Очищаем подписку при ошибках, которые означают что она невалидна:
      //   410 Gone — отписалась/устройство удалило
      //   404 Not Found — endpoint больше не существует
      //   403 BadJwtToken (Apple) — VAPID отвергнут конкретно для этой подписки (часто = просрочка)
      //   403 + body содержит "BadJwtToken"
      const body = String(e?.body || "");
      const isBadJwt = e?.statusCode === 403 && /BadJwtToken|Forbidden/i.test(body);
      if (e?.statusCode === 410 || e?.statusCode === 404 || isBadJwt) {
        dead.push(i);
      }
      console.error("[push] send failed:", e?.statusCode, body.slice(0, 200));
    }
  }));
  if (dead.length) {
    pushSubscriptions = pushSubscriptions.filter((_, i) => !dead.includes(i));
    await savePushSubs();
    console.log(`[push] cleaned up ${dead.length} dead subscription(s), remaining: ${pushSubscriptions.length}`);
  }
}

// Periodic poller: detect transition into "waiting" status, send push.
const prevOpenQuestionBySid = new Map<string, boolean>();
setInterval(async () => {
  try {
    const sessions = await snapshot();
    for (const s of sessions) {
      if (!s.tty || s.isSelf) continue;
      const prev = prevStatusBySid.get(s.sessionId);
      if (prev && prev !== "waiting" && s.status === "waiting") {
        const title = s.title || s.cwdLabel || "Claude";
        sendPushToAll({ title: `${title}: ждёт ответа`, body: "Claude закончил и ждёт от тебя ввода", tag: s.sessionId }).catch(() => {});
      }
      prevStatusBySid.set(s.sessionId, s.status);
      // Push на появление НОВОГО открытого вопроса (AskUserQuestion)
      const prevQ = prevOpenQuestionBySid.get(s.sessionId) ?? false;
      if (!prevQ && s.hasOpenQuestion) {
        const title = s.title || s.cwdLabel || "Claude";
        sendPushToAll({ title: `❓ ${title} спрашивает`, body: "Открой панель — нужен твой выбор", tag: "q-" + s.sessionId }).catch(() => {});
      }
      prevOpenQuestionBySid.set(s.sessionId, !!s.hasOpenQuestion);
    }
  } catch (e) { console.error("[push poller]", e); }
}, 3000);

// === Update mechanism ===
// Локальный RELEASE.json (копируется через setup-local.ts) vs remote на GitHub.
// /api/update-info — клиент опрашивает, видит ли он апдейт. /api/update-apply — запустить.
type Release = { version: string; date?: string; notes?: string[] };
let localRelease: Release | null = null;
let remoteRelease: Release | null = null;
let remoteHistory: Release[] = [];  // массив прошлых релизов с github (для накопленного changelog'а)
const RELEASE_FILE = join(homedir(), ".cc-dashboard", "RELEASE.json");
const HISTORY_FILE = join(homedir(), ".cc-dashboard", "RELEASE-history.json");
const REPO_PATH_FILE = join(homedir(), ".cc-dashboard", "repo-path.txt");
try { localRelease = await Bun.file(RELEASE_FILE).json(); }
catch { localRelease = { version: "0.0.0" }; }
// Также читаем локальный history если есть — он копируется из репо через applyUpdate
try { remoteHistory = await Bun.file(HISTORY_FILE).json(); }
catch { remoteHistory = []; }

async function deriveRawReleaseUrl(): Promise<string | null> {
  // Извлекает origin из git-репо и формирует raw.githubusercontent URL для RELEASE.json
  try {
    const repoPath = (await Bun.file(REPO_PATH_FILE).text()).trim();
    const proc = Bun.spawnSync(["git", "-C", repoPath, "remote", "get-url", "origin"]);
    const remote = proc.stdout.toString().trim();
    // https://github.com/owner/repo.git → https://raw.githubusercontent.com/owner/repo/main/RELEASE.json
    const m = remote.match(/github\.com[:\/]([^/]+)\/([^/.]+)/);
    if (!m) return null;
    return `https://raw.githubusercontent.com/${m[1]}/${m[2]}/main/RELEASE.json`;
  } catch { return null; }
}

let rawReleaseUrl: string | null = await deriveRawReleaseUrl();
if (rawReleaseUrl) console.log(`[update] poll URL: ${rawReleaseUrl}`);

// Авто-apply: если в ~/.cc-dashboard/auto-update.flag существует — обновляемся без UI-confirmation.
// Это для разработчика (автор репо). Обычные пользователи (без флага) видят кнопку с changelog.
const AUTO_UPDATE_FLAG = join(homedir(), ".cc-dashboard", "auto-update.flag");
const UPDATE_STATUS_FILE = join(homedir(), ".cc-dashboard", "update-status.json");

// Глобальное состояние процесса обновления. null = ничего не идёт.
// Phase прогрессирует: start (5) → git (15) → install (40) → copy (75) → restart (95) → finalize (99) → done (100).
let updateState: { phase: string; percent: number; startedAt: string } | null = null;

// При старте процесса: если есть update-status.json — мы только что перезапустились после апдейта.
// Доводим прогресс до 100% и убираем оверлей через 4 сек (за это время фронт делает location.reload()).
try {
  if (existsSync(UPDATE_STATUS_FILE)) {
    const saved = await Bun.file(UPDATE_STATUS_FILE).json();
    updateState = { phase: "finalize", percent: 99, startedAt: saved.startedAt || new Date().toISOString() };
    setTimeout(() => {
      updateState = { phase: "done", percent: 100, startedAt: updateState!.startedAt };
      try { unlinkSync(UPDATE_STATUS_FILE); } catch {}
      setTimeout(() => { updateState = null; }, 4000);
    }, 1500);
  }
} catch (e) { console.error("[update] cannot finalize:", e); }

// Универсальный apply: используется и auto-apply, и UI кнопкой «Обновить сейчас».
// Без bash-child-process'ов, без launchctl unload — просто in-process: pull, copy, exit.
// LaunchAgent KeepAlive=true сам перезапустит — новый процесс прочтёт UPDATE_STATUS_FILE и доведёт прогресс.
async function applyUpdate(): Promise<{ ok: boolean; error?: string }> {
  if (updateState && updateState.phase !== "done") return { ok: false, error: "уже идёт обновление" };
  const startedAt = new Date().toISOString();
  updateState = { phase: "start", percent: 5, startedAt };
  console.log(`[update] starting at ${startedAt}`);
  try {
    const repoPath = (await Bun.file(REPO_PATH_FILE).text()).trim();
    // 1. git pull --ff-only (5 → 30%)
    updateState = { phase: "git", percent: 15, startedAt };
    const oldLockMtime = existsSync(join(repoPath, "bun.lock")) ? statSync(join(repoPath, "bun.lock")).mtimeMs : 0;
    const gp = Bun.spawnSync(["git", "pull", "--ff-only"], { cwd: repoPath });
    if (gp.exitCode !== 0) {
      const err = gp.stderr?.toString() || "git pull failed";
      console.error(`[update] git pull failed: ${err}`);
      updateState = null;
      return { ok: false, error: err.trim() };
    }
    updateState = { phase: "git-done", percent: 30, startedAt };
    // 2. bun install — только если bun.lock изменился (30 → 70%)
    const newLockMtime = existsSync(join(repoPath, "bun.lock")) ? statSync(join(repoPath, "bun.lock")).mtimeMs : 0;
    if (newLockMtime !== oldLockMtime) {
      console.log("[update] bun.lock changed → bun install");
      updateState = { phase: "install", percent: 40, startedAt };
      const bi = Bun.spawnSync(["bun", "install"], { cwd: repoPath });
      if (bi.exitCode !== 0) {
        console.error("[update] bun install failed");
        updateState = null;
        return { ok: false, error: "bun install failed" };
      }
    }
    updateState = { phase: "install-done", percent: 70, startedAt };
    // 3. Copy свежие файлы в RUNTIME (~/.cc-dashboard) (70 → 90%)
    const RUNTIME = join(homedir(), ".cc-dashboard");
    for (const f of ["server.ts", "agents.ts", "package.json", "bun.lock", "setup-auth.ts", "setup-local.ts", "RELEASE.json", "RELEASE-history.json"]) {
      try { cpSync(join(repoPath, f), join(RUNTIME, f)); } catch (e) { console.warn(`[update] skip ${f}:`, e); }
    }
    try { cpSync(join(repoPath, "node_modules"), join(RUNTIME, "node_modules"), { recursive: true }); } catch {}
    try { cpSync(join(repoPath, "icons"), join(RUNTIME, "icons"), { recursive: true }); } catch {}
    mkdirSync(join(RUNTIME, "tools"), { recursive: true });
    cpSync(join(repoPath, "tools", "export-transcripts.ts"), join(RUNTIME, "tools", "export-transcripts.ts"));
    updateState = { phase: "copied", percent: 90, startedAt };
    // 4. Persist state для нового процесса
    await Bun.write(UPDATE_STATUS_FILE, JSON.stringify({ phase: "restart", percent: 95, startedAt }));
    updateState = { phase: "restart", percent: 95, startedAt };
    // 4.5. Флаг для нового процесса: после restart запустить setup-local.ts
    // (иначе новые pieces типа iTerm2/whisper-cpp/автопрофилей не установятся).
    try { await Bun.write(join(RUNTIME, "pending-setup.flag"), String(Date.now())); } catch {}
    // 5. process.exit — KeepAlive=true рестартит
    console.log("[update] exit for restart by launchd (pending-setup.flag written)");
    setTimeout(() => process.exit(0), 600);
    return { ok: true };
  } catch (e: any) {
    updateState = null;
    console.error("[update] failed:", e);
    return { ok: false, error: String(e?.message ?? e) };
  }
}

async function autoApplyIfFlagged() {
  try {
    if (!existsSync(AUTO_UPDATE_FLAG)) return;
    const local = localRelease?.version ?? "0.0.0";
    const remote = remoteRelease?.version ?? local;
    if (compareVersions(local, remote) >= 0) return;
    if (updateState) return;  // уже идёт
    console.log(`[auto-update] flag present, v${local} → v${remote}, applying…`);
    await applyUpdate();
  } catch (e) {
    console.error("[auto-update] failed:", e);
  }
}

async function pollRemoteRelease() {
  if (!rawReleaseUrl) return;
  try {
    const res = await fetch(rawReleaseUrl, { cache: "no-store" });
    if (!res.ok) return;
    remoteRelease = await res.json();
    // Параллельно подтягиваем RELEASE-history.json — массив прошлых версий.
    // URL получаем заменой имени файла в rawReleaseUrl.
    const historyUrl = rawReleaseUrl.replace(/RELEASE\.json$/, "RELEASE-history.json");
    try {
      const hr = await fetch(historyUrl, { cache: "no-store" });
      if (hr.ok) {
        const arr = await hr.json();
        if (Array.isArray(arr)) remoteHistory = arr;
      }
    } catch {}
    await autoApplyIfFlagged();
  } catch {}
}
pollRemoteRelease();
setInterval(pollRemoteRelease, 10 * 60 * 1000);  // every 10 min

function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map(Number), pb = b.split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] ?? 0, y = pb[i] ?? 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

// === Auth ===
const AUTH_FILE = join(homedir(), ".cc-dashboard", "auth.json");
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;  // 24h server-side token validity. Cookie itself is session-only (см. cookieHeader).
type AuthUser = {
  login: string;
  hash: string;
  // Опциональный whitelist по custom-title. Если задан и непустой — пользователь
  // видит и работает только с этими сессиями, не создаёт новые. Если поле
  // отсутствует или пустой массив — admin (видит всё, как раньше).
  allowedSessionTitles?: string[];
};
type AuthConfig = { users: AuthUser[]; secret: string };
let authConfig: AuthConfig | null = null;
try { authConfig = await Bun.file(AUTH_FILE).json(); } catch {}
if (!authConfig) console.warn(`[auth] ${AUTH_FILE} not found — server will refuse all traffic. Run: bun run ~/.cc-dashboard/setup-auth.ts`);

function makeToken(login: string, secret: string): string {
  const exp = Date.now() + SESSION_TTL_MS;
  const payload = `${login}.${exp}`;
  const sig = createHmac("sha256", secret).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}
function verifyToken(token: string, secret: string): string | null {
  // Login может содержать точки (например, email) — используем lastIndexOf, не split.
  const lastDot = token.lastIndexOf(".");
  if (lastDot < 0) return null;
  const sig = token.slice(lastDot + 1);
  const payload = token.slice(0, lastDot);
  const expDot = payload.lastIndexOf(".");
  if (expDot < 0) return null;
  const expStr = payload.slice(expDot + 1);
  const login = payload.slice(0, expDot);
  const exp = parseInt(expStr, 10);
  if (!Number.isFinite(exp) || Date.now() > exp) return null;
  const expected = createHmac("sha256", secret).update(payload).digest("base64url");
  if (sig.length !== expected.length) return null;
  let diff = 0;
  for (let i = 0; i < sig.length; i++) diff |= sig.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0 ? login : null;
}
function getSessionLogin(req: Request): string | null {
  if (!authConfig) return null;
  const cookie = req.headers.get("cookie") ?? "";
  const m = cookie.match(/(?:^|;\s*)cc_session=([^;]+)/);
  if (!m) return null;
  return verifyToken(decodeURIComponent(m[1]), authConfig.secret);
}
function getCurrentUser(req: Request): AuthUser | null {
  const login = getSessionLogin(req);
  if (!login || !authConfig) return null;
  return authConfig.users.find(u => u.login === login) ?? null;
}
function isRestrictedUser(u: AuthUser | null): boolean {
  return !!(u?.allowedSessionTitles && u.allowedSessionTitles.length > 0);
}
function filterSnapshotForUser<T extends { title?: string | null }>(snap: T[], u: AuthUser | null): T[] {
  if (!isRestrictedUser(u)) return snap;
  const allowed = new Set(u!.allowedSessionTitles);
  return snap.filter(s => s.title != null && allowed.has(s.title));
}
async function checkSessionAccess(u: AuthUser | null, sid: string): Promise<boolean> {
  if (!isRestrictedUser(u)) return true;
  const snap = await snapshot();
  const s = snap.find((x: any) => x.sessionId === sid);
  if (!s || !s.title) return false;
  return u!.allowedSessionTitles!.includes(s.title);
}
function cookieHeader(token: string | null, remember = false): string {
  if (!token) return `cc_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;
  // Без Max-Age = session cookie (пропадает при закрытии браузера/PWA).
  // С Max-Age = persistent cookie (переживает закрытие) — если юзер поставил «Запомнить меня».
  // 90 дней = 7776000 сек — стандартный «остаться залогиненным» интервал.
  const maxAge = remember ? "; Max-Age=7776000" : "";
  return `cc_session=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax${maxAge}`;
}
function isPublicAsset(pathname: string): boolean {
  return pathname === "/manifest.json"
    || pathname === "/sw.js"
    || pathname === "/icon.svg"
    || pathname === "/api/health"
    || /^\/icon-\d+\.png$/.test(pathname);
}

const LOGIN_HTML = `<!doctype html>
<html lang="ru"><head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
<meta name="theme-color" content="#0d1117" />
<link rel="manifest" href="/manifest.json" />
<link rel="apple-touch-icon" sizes="180x180" href="/icon-180.png?v=2" />
<link rel="icon" type="image/svg+xml" href="/icon.svg?v=2" />
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=UnifrakturCook:wght@700&display=swap" rel="stylesheet">
<title> </title>
<script>
  // Применяем сохранённую тему ДО рендера, чтобы не было «вспышки» тёмной при светлой
  (function() {
    try {
      var t = localStorage.getItem("theme") || "dark";
      document.documentElement.classList.add("theme-" + t);
      if (t === "light") {
        document.querySelector('meta[name="theme-color"]').setAttribute("content", "#f6f8fa");
      }
    } catch (e) {}
  })();
</script>
<style>
  html.theme-dark { color-scheme: dark; }
  html.theme-light { color-scheme: light; }
  * { box-sizing: border-box; }
  body { font: 14px/1.4 -apple-system, "SF Pro Text", system-ui, sans-serif; background: #0d1117; color: #c9d1d9; margin: 0; min-height: 100dvh; display: flex; align-items: center; justify-content: center; padding: 20px; }
  html.theme-light body { background: #f6f8fa; color: #1f2328; }
  .login-box { width: 100%; max-width: 380px; display: flex; flex-direction: column; gap: 22px; }
  h1 { font-family: 'UnifrakturCook', serif; font-size: clamp(34px, 8vw, 52px); font-weight: 700; margin: 0 0 8px; text-align: center; color: #f0f6fc; letter-spacing: 0.04em; text-shadow: 0 0 14px rgba(255,255,255,0.1), 0 2px 6px rgba(0,0,0,0.5); position: relative; }
  html.theme-light h1 { color: #0d1117; text-shadow: none; }
  h1 .blood { position: absolute; left: 0; right: 0; top: 0; color: #a30000; pointer-events: none; text-shadow: 0 0 10px rgba(180,0,0,0.55), 0 2px 6px rgba(60,0,0,0.7); clip-path: inset(0 0 100% 0); animation: bloodDrip 90s linear infinite; animation-delay: -80s; will-change: clip-path, opacity; }
  html.theme-light h1 .blood { display: none; }
  @keyframes bloodDrip {
    0%, 94% { clip-path: inset(0 0 100% 0); opacity: 0.92; }
    97% { clip-path: inset(0 0 50% 0); opacity: 0.92; }
    98.5% { clip-path: inset(0 0 0 0); opacity: 0.92; }
    99.5% { clip-path: inset(0 0 0 0); opacity: 0.8; }
    100% { clip-path: inset(0 0 0 0); opacity: 0; }
  }
  form { display: flex; flex-direction: column; gap: 12px; }
  input { background: #161b22; border: 1px solid #30363d; color: #e6edf3; border-radius: 24px; padding: 14px 22px; font-size: 16px; font-family: inherit; width: 100%; box-sizing: border-box; }
  html.theme-light input { background: #ffffff; border-color: #d0d7de; color: #1f2328; }
  input::placeholder { color: #6e7681; }
  input:focus { outline: 0; border-color: #58a6ff; }
  html.theme-light input:focus { border-color: #0969da; }
  button { background: #21262d; border: 0; color: #ffffff; border-radius: 24px; padding: 14px 22px; font-size: 16px; font-weight: 500; cursor: pointer; font-family: inherit; transition: background 0.15s, transform 0.15s; margin-top: 4px; }
  button:hover { background: #30363d; }
  html.theme-light button { background: #eaeef2; color: #1f2328; }
  html.theme-light button:hover { background: #d0d7de; }
  button:active { transform: scale(0.98); }
  button:disabled { opacity: 0.5; cursor: not-allowed; }
  .err { color: #f85149; font-size: 13px; min-height: 18px; text-align: center; }
  .remember-row { display: flex; align-items: center; gap: 8px; color: #8b949e; font-size: 13px; cursor: pointer; user-select: none; padding: 2px 0; }
  .remember-row input { width: 16px; height: 16px; accent-color: #58a6ff; cursor: pointer; margin: 0; }
  body.theme-light .remember-row { color: #57606a; }
</style>
</head><body>
<div class="login-box">
  <h1>CC Dashboard<span class="blood" aria-hidden="true">CC Dashboard</span></h1>
  <form id="f" autocomplete="on">
    <input id="login" name="login" type="text" placeholder="Логин" autocomplete="username" autocapitalize="off" autocorrect="off" spellcheck="false" required />
    <input id="password" name="password" type="password" placeholder="Пароль" autocomplete="current-password" required />
    <label class="remember-row"><input id="remember" type="checkbox" /> <span>Запомнить меня</span></label>
    <button type="submit" id="submit">Войти</button>
    <div class="err" id="err"></div>
  </form>
</div>
<script>
const f = document.getElementById("f");
const err = document.getElementById("err");
const btn = document.getElementById("submit");
const rememberEl = document.getElementById("remember");
// Восстанавливаем прошлый выбор — если юзер один раз поставил, при следующем логине галка уже стоит
try { if (localStorage.getItem("cc_remember") === "1") rememberEl.checked = true; } catch {}
f.addEventListener("submit", async (e) => {
  e.preventDefault();
  err.textContent = "";
  btn.disabled = true;
  const remember = rememberEl.checked;
  try { localStorage.setItem("cc_remember", remember ? "1" : "0"); } catch {}
  try {
    const res = await fetch("/api/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        login: document.getElementById("login").value,
        password: document.getElementById("password").value,
        remember,
      }),
    });
    if (res.ok) {
      location.href = "/";
    } else {
      const data = await res.json().catch(() => ({}));
      err.textContent = data.error || "Ошибка входа";
    }
  } catch (e2) {
    err.textContent = "Сетевая ошибка: " + e2;
  } finally {
    btn.disabled = false;
  }
});
</script>
</body></html>`;

Bun.serve({
  port: PORT,
  // idleTimeout 60s — без этого тяжёлые операции (whisper transcribe 7-8с, snapshot,
  // upload) затыкают event loop, и Bun рвёт HTTP-соединения через дефолтные 10с.
  // С 60с все обычные запросы помещаются.
  idleTimeout: 60,
  async fetch(req) {
    const url = new URL(req.url);

    // === AUTH GATE ===
    if (!authConfig) {
      return new Response("Auth не настроен. Запусти: bun run ~/.cc-dashboard/setup-auth.ts", { status: 503 });
    }
    if (url.pathname === "/login") {
      return new Response(LOGIN_HTML, { headers: { "content-type": "text/html; charset=utf-8" } });
    }
    if (url.pathname === "/api/login" && req.method === "POST") {
      const body = await req.json().catch(() => null) as { login?: string; password?: string; remember?: boolean } | null;
      if (!body || typeof body.login !== "string" || typeof body.password !== "string") {
        return Response.json({ error: "Неверный запрос" }, { status: 400 });
      }
      const user = authConfig.users.find(u => u.login === body.login);
      const ok = user ? await Bun.password.verify(body.password, user.hash).catch(() => false) : false;
      if (!ok) {
        console.log(`[/api/login] FAIL login="${body.login}" user_found=${!!user}`);
        return Response.json({ error: "Неверный логин или пароль" }, { status: 401 });
      }
      const remember = body.remember === true;
      console.log(`[/api/login] OK login="${body.login}" remember=${remember}`);
      const token = makeToken(user!.login, authConfig.secret);
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json", "set-cookie": cookieHeader(token, remember) },
      });
    }
    if (url.pathname === "/api/logout") {
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json", "set-cookie": cookieHeader(null) },
      });
    }

    // Public assets bypass auth (PWA needs manifest/icons before login)
    const isPublic = isPublicAsset(url.pathname);
    let authedLogin: string | null = null;
    let authedUser: AuthUser | null = null;
    if (!isPublic) {
      authedLogin = getSessionLogin(req);
      if (!authedLogin) {
        if (url.pathname === "/") {
          return new Response(null, { status: 302, headers: { location: "/login" } });
        }
        return Response.json({ error: "unauthorized" }, { status: 401 });
      }
      authedUser = authConfig?.users.find(u => u.login === authedLogin) ?? null;
    }

    // Per-user whitelist guard для restricted-пользователей:
    // 1) /api/session/new запрещаем (создание сессий)
    // 2) admin-операции на ФС / процессах / обновлении запрещаем целиком
    // 3) любые /api/session/<sid>/* запросы пропускаем только если sid в whitelist
    // Поверх этого фильтруются /api/sessions, /api/stream, /api/archived-sessions,
    // /api/hidden-sessions, /api/restore (см. соответствующие handlers).
    if (!isPublic && isRestrictedUser(authedUser)) {
      if (url.pathname === "/api/session/new" && req.method === "POST") {
        return Response.json({ error: "forbidden: creating sessions is not allowed for restricted users" }, { status: 403 });
      }
      // admin-операции
      const ADMIN_PATHS = new Set([
        "/api/find-by-name",
        "/api/open-path",
        "/api/check-existing",
        "/api/update-apply",
        "/api/update-info",
      ]);
      if (ADMIN_PATHS.has(url.pathname)) {
        return Response.json({ error: "forbidden: admin-only endpoint" }, { status: 403 });
      }
      const sessionMatch = url.pathname.match(/^\/api\/session\/([^/]+)(\/|$)/);
      if (sessionMatch) {
        const sid = sessionMatch[1];
        if (!await checkSessionAccess(authedUser, sid)) {
          return Response.json({ error: "forbidden: session not in your whitelist" }, { status: 403 });
        }
      }
    }

    // === ROUTING ===
    if (url.pathname === "/") {
      return new Response(HTML, {
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-cache, no-store, must-revalidate",
          "pragma": "no-cache",
          "expires": "0",
        },
      });
    }
    if (url.pathname === "/manifest.json") {
      return new Response(MANIFEST_JSON, { headers: { "content-type": "application/manifest+json" } });
    }
    if (url.pathname === "/sw.js") {
      return new Response(SERVICE_WORKER_JS, {
        headers: {
          "content-type": "application/javascript",
          "cache-control": "no-cache, no-store, must-revalidate",
          "pragma": "no-cache",
          "expires": "0",
        },
      });
    }
    if (url.pathname === "/icon.svg") {
      return new Response(ICON_SVG, { headers: { "content-type": "image/svg+xml" } });
    }
    const agentIcon = url.pathname.match(/^\/icons\/(agent-(?:claude|kimi|agy|codex)\.svg)$/);
    if (agentIcon) {
      const file = Bun.file(join(import.meta.dir, "icons", agentIcon[1]));
      if (!await file.exists()) return new Response("not found", { status: 404 });
      return new Response(file, { headers: { "content-type": "image/svg+xml", "cache-control": "private, max-age=86400" } });
    }
    const pngMatch = url.pathname.match(/^\/icon-(180|192|512)\.png$/);
    if (pngMatch) {
      const path = `${homedir()}/.cc-dashboard/icons/icon-${pngMatch[1]}.png`;
      try {
        const file = Bun.file(path);
        return new Response(file, { headers: { "content-type": "image/png", "cache-control": "public, max-age=86400" } });
      } catch { return new Response("not found", { status: 404 }); }
    }
    if (url.pathname === "/api/health") {
      // Без авторизации — клиент дёргает каждые 10с, чтобы проверить связность.
      return Response.json({ ok: true, ts: Date.now() }, { headers: { "cache-control": "no-store" } });
    }
    if (url.pathname === "/api/commands") {
      return Response.json(await discoverPluginCommands());
    }
    if (url.pathname === "/api/update-info") {
      const local = localRelease?.version ?? "0.0.0";
      const remote = remoteRelease?.version ?? local;
      const available = compareVersions(local, remote) < 0;
      // Если есть history — собираем все пропущенные релизы между local и remote.
      // Иначе fallback на notes только последней версии (старое поведение).
      let releases: Release[] = [];
      if (available && remoteHistory.length > 0) {
        releases = remoteHistory
          .filter(r => compareVersions(r.version, local) > 0 && compareVersions(r.version, remote) <= 0)
          .sort((a, b) => compareVersions(b.version, a.version));  // сначала самые свежие
      } else if (available && remoteRelease) {
        releases = [remoteRelease];
      }
      return Response.json({
        local, remote, available,
        notes: available ? (remoteRelease?.notes ?? []) : [],  // backward-compat для старых клиентов
        releases,  // новое поле: массив пропущенных релизов с их notes
        date: remoteRelease?.date,
        canApply: !!rawReleaseUrl,
      }, { headers: { "cache-control": "no-store" } });
    }
    if (url.pathname === "/api/update-apply" && req.method === "POST") {
      // In-process apply: НЕ запускаем setup-local.ts через bash-фон (parent gets killed by launchctl unload,
      // children умирают, до launchctl load не доходит → сервер мёртв до watchdog). Вместо этого:
      // pull → cpSync → process.exit(0). LaunchAgent KeepAlive=true сам перезапустит.
      // Запускаем в фоне чтоб быстро вернуть HTTP-ответ клиенту (он начнёт показывать overlay).
      (async () => {
        const r = await applyUpdate();
        if (!r.ok) console.error(`[update-apply] failed: ${r.error}`);
      })();
      return Response.json({ ok: true, message: "Обновление запущено. Дашборд перезагрузится через несколько секунд." });
    }
    if (url.pathname === "/api/update-status") {
      // Polling от фронта пока показывается overlay. Возвращаем текущий phase/percent.
      return Response.json(updateState || { phase: "idle", percent: 0 }, {
        headers: { "cache-control": "no-store" },
      });
    }
    if (url.pathname === "/api/push/vapid-public-key") {
      return Response.json({ key: vapidKeys?.publicKey ?? null });
    }
    if (url.pathname === "/api/push/subscribe" && req.method === "POST") {
      const body = await req.json().catch(() => null) as PushSubscriptionJSON | null;
      if (!body?.endpoint || !body?.keys?.p256dh || !body?.keys?.auth) {
        return Response.json({ error: "bad subscription" }, { status: 400 });
      }
      // dedupe by endpoint
      pushSubscriptions = pushSubscriptions.filter(s => s.endpoint !== body.endpoint);
      pushSubscriptions.push(body);
      await savePushSubs();
      console.log(`[push] subscribed, total=${pushSubscriptions.length}`);
      return Response.json({ ok: true });
    }
    if (url.pathname === "/api/push/unsubscribe" && req.method === "POST") {
      const body = await req.json().catch(() => null) as { endpoint?: string } | null;
      if (!body?.endpoint) return Response.json({ error: "bad request" }, { status: 400 });
      pushSubscriptions = pushSubscriptions.filter(s => s.endpoint !== body.endpoint);
      await savePushSubs();
      return Response.json({ ok: true });
    }
    if (url.pathname === "/api/push/test" && req.method === "POST") {
      await sendPushToAll({ title: "CC Dashboard", body: "Тестовое уведомление работает" });
      return Response.json({ ok: true, subs: pushSubscriptions.length });
    }
    if (url.pathname === "/api/sessions") {
      return Response.json(filterSnapshotForUser(await snapshot(), authedUser));
    }
    if (url.pathname === "/api/me") {
      return Response.json({
        login: authedLogin,
        isRestricted: isRestrictedUser(authedUser),
        allowedSessionTitles: authedUser?.allowedSessionTitles ?? [],
      });
    }
    // kid-dash override: мама подтвердила «точно прервать урок» → разблокировка на 60 сек
    if (url.pathname === "/api/kid-dash/override" && req.method === "POST") {
      kidDashOverrideUntil = Date.now() + KID_DASH_OVERRIDE_DURATION_MS;
      // Сбросить кэш состояния чтобы изменения применились сразу
      kidDashStateCache = { at: 0, value: null };
      return Response.json({ ok: true, overrideUntil: kidDashOverrideUntil });
    }
    if (url.pathname === "/api/kid-dash/override" && req.method === "DELETE") {
      kidDashOverrideUntil = null;
      kidDashStateCache = { at: 0, value: null };
      return Response.json({ ok: true });
    }
    if (url.pathname === "/api/stream") {
      const stream = new ReadableStream({
        async start(controller) {
          let closed = false;
          const send = async () => {
            if (closed) return;
            try {
              const data = filterSnapshotForUser(await snapshot(), authedUser);
              if (closed) return;
              controller.enqueue(`data: ${JSON.stringify(data)}\n\n`);
            } catch (e: any) {
              // НЕ закрываем stream при единичной ошибке snapshot — продолжаем пытаться.
              // Только ERR_INVALID_STATE значит controller уже мёртв.
              if (e?.code === "ERR_INVALID_STATE") { closed = true; return; }
              console.error("[sse] snapshot error (continue):", e?.message ?? e);
            }
          };
          await send();
          const interval = setInterval(send, 2000);
          // Heartbeat каждые 15 сек чтобы client watchdog знал что соединение живо
          // (даже если snapshot ничего не отдал из-за ошибки).
          const heartbeat = setInterval(() => {
            if (closed) return;
            try { controller.enqueue(`data: ping\n\n`); } catch { closed = true; }
          }, 15000);
          req.signal.addEventListener("abort", () => {
            closed = true;
            clearInterval(interval);
            clearInterval(heartbeat);
            try { controller.close(); } catch {}
          });
        },
      });
      return new Response(stream, {
        headers: {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          "connection": "keep-alive",
        },
      });
    }

    if (url.pathname === "/api/models") {
      // Список моделей которые понимает установленный claude CLI + модели других агентов.
      const claudeModels = await discoverModels();
      return Response.json({ models: claudeModels, byAgent: getAgentModels() });
    }
    if (url.pathname === "/api/find-by-name" && req.method === "POST") {
      // Поиск файла по имени. Используется для inline-code-блоков где упомянуто только
      // имя файла без пути. Комбинирует Spotlight (mdfind под $HOME) + прямой поиск в
      // /tmp/cc-dashboard/ и /private/tmp/claude-501/*/scratchpad/ (Spotlight их не индексирует,
      // но Claude Code складывает туда файлы через Write tool). Возвращает первое совпадение.
      const body = await req.json().catch(() => ({})) as { name?: string };
      const rawName = String(body.name ?? "").trim();
      const name = rawName.replace(/[^\p{L}\p{N}_.\-]/gu, "").slice(0, 100);
      if (!name || name.length < 3) return Response.json({ error: "bad name" }, { status: 400 });
      const matches: string[] = [];
      // 1. Spotlight под $HOME
      try {
        const proc = Bun.spawn(["mdfind", "-name", name, "-onlyin", homedir()], { stdout: "pipe", stderr: "pipe" });
        const out = await new Response(proc.stdout).text();
        await proc.exited;
        const paths = out.trim().split("\n").filter(p => p && p.startsWith("/"));
        const exactMatches = paths.filter(p => p.split("/").pop() === name);
        matches.push(...(exactMatches.length > 0 ? exactMatches : paths));
      } catch {}
      // 2. Fallback: /tmp/cc-dashboard/ (dashboard uploads) — plain filesystem check
      const tmpDashPath = join(UPLOAD_DIR, name);
      if (existsSync(tmpDashPath)) matches.push(tmpDashPath);
      // 3. Fallback: /private/tmp/claude-501/*/scratchpad/ (Claude Code Write outputs)
      // Spotlight не индексирует /tmp; используем find для сканирования scratchpad-директорий.
      try {
        const scratchRoot = "/private/tmp/claude-501";
        if (existsSync(scratchRoot)) {
          const findProc = Bun.spawn(["find", scratchRoot, "-name", name, "-type", "f"], { stdout: "pipe", stderr: "ignore" });
          const findOut = await new Response(findProc.stdout).text();
          await findProc.exited;
          const scratchPaths = findOut.trim().split("\n").filter(p => p && p.startsWith("/"));
          matches.push(...scratchPaths);
        }
      } catch {}
      // dedup
      const uniq = Array.from(new Set(matches));
      return Response.json({ matches: uniq.slice(0, 5) });
    }
    if (url.pathname === "/api/open-path" && req.method === "POST") {
      const body = await req.json().catch(() => ({})) as { path?: string };
      let p = String(body.path ?? "").trim();
      if (!p) return Response.json({ error: "no path" }, { status: 400 });
      // Срезать line-суффикс (:NNN) — это для редактора, Finder его не понимает
      p = p.replace(/:\d+(:\d+)?$/, "");
      // Tilde-expand
      if (p.startsWith("~")) p = p.replace(/^~/, homedir());
      // Безопасность: разрешаем пути под $HOME, /tmp/ (system temp), и /private/tmp/claude-501/*/scratchpad/
      // (там Claude Code кладёт файлы через Write tool — Spotlight их не индексирует, но открыть можно).
      const allowed = p.startsWith(homedir() + "/") || p === homedir() || p.startsWith("/tmp/") || p.startsWith("/private/tmp/claude-501/");
      if (!allowed) return Response.json({ error: "path outside allowed scope" }, { status: 403 });
      // Если файла нет — AppleScript reveal тихо откроет какую-то ближайшую папку,
      // пользователь не поймёт куда его «привело». Сразу возвращаем 404 с понятной ошибкой.
      if (!existsSync(p)) return Response.json({ error: p.startsWith("/tmp/") ? "файл удалён из /tmp — Claude сохранил его во временную папку. Попроси Claude пересохранить в постоянное место (~/Documents/)." : "файл не найден" }, { status: 404 });
      const pathEsc = p.replace(/"/g, '\\"');
      // reveal POSIX file работает и для папок (подсвечивает в Finder), и для файлов (показывает в родительской)
      const script = `tell application "Finder"
        reveal POSIX file "${pathEsc}"
        activate
      end tell
      return "ok"`;
      const proc = Bun.spawn(["osascript", "-e", script], { stdout: "pipe", stderr: "pipe" });
      const [, err] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);
      await proc.exited;
      if (err.trim()) return Response.json({ error: err.trim() }, { status: 500 });
      return Response.json({ ok: true });
    }

    const interruptMatch = url.pathname.match(/^\/api\/session\/([^/]+)\/interrupt$/);
    if (interruptMatch && req.method === "POST") {
      const sid = interruptMatch[1];
      const meta = sessionMeta.get(sid);
      if (!meta?.tty) return Response.json({ error: "no tty" }, { status: 400 });
      // Используем sendRawKey('escape') — он шлёт Esc через CGEventPostToPid без system-wide activate.
      // Раньше тут был AppleScript с `activate`, который выкидывал Terminal в фронт.
      const itTty = await verifiedTty(sid);
      if (!itTty) return Response.json({ error: "no tty" }, { status: 400 });
      const { ok, error } = await sendRawKey(itTty, "escape");
      console.log(`[interrupt ${itTty}] sendRawKey escape: ok=${ok} err=${error ?? ""}`);
      if (!ok) return Response.json({ error: error ?? "send failed" }, { status: 500 });
      return Response.json({ ok: true });
    }

    const hideMatch = url.pathname.match(/^\/api\/session\/([^/]+)\/hide$/);
    if (hideMatch && req.method === "POST") {
      hiddenSids.set(hideMatch[1], {});
      await saveHiddenSids();
      return Response.json({ ok: true, total: hiddenSids.size });
    }
    const closeMatch = url.pathname.match(/^\/api\/session\/([^/]+)\/close$/);
    if (closeMatch && req.method === "POST") {
      // mode: "hide" (default) — kill + close-tab + hide в drawer «Закрытые сессии»
      //       "delete" — kill + close-tab + удалить jsonl (безвозвратно)
      //       "sleep"  — kill + close-tab, jsonl цел, карточка остаётся на welcome-grid
      //                  (все мёртвые сессии на welcome-grid показываются как «спит»
      //                   и оживляются одинаковой кнопкой «Разбудить» через /api/restore).
      const body = await req.json().catch(() => ({})) as { mode?: string };
      const mode = body.mode === "delete" ? "delete" : body.mode === "sleep" ? "sleep" : "hide";
      const sid = closeMatch[1];
      if (sid === mainSessionSid) {
        return Response.json({ error: "Главную сессию дашборда нельзя закрыть" }, { status: 403 });
      }
      if (restoringSessions.has(sid) || closingSessions.has(sid) || switchingSessions.has(sid)) {
        return Response.json({ error: "Сессия уже запускается или закрывается" }, { status: 409 });
      }
      closingSessions.add(sid);
      try {
        const meta = sessionMeta.get(sid);
        const agent = getSessionAgentState(sid);
        const external = agent && agent.agent !== "claude";
        const tty = external ? await verifyExternalTty(sid) : meta?.tty;
        const pid = external ? (tty ? agent.pid : undefined) : meta?.pid;
        const jsonlPath = meta?.jsonlPath;
        if (mode !== "delete" && meta?.cwd && meta.title && /^[0-9a-f-]{36}$/i.test(sid)) {
          try { await syncSessionArchive(sid, meta.title, meta.cwd, meta.jsonlPath, true); }
          catch (error) {
            return Response.json({ error: "Не удалось сохранить историю: " + (error instanceof Error ? error.message : String(error)) }, { status: 500 });
          }
        }
        if (mode !== "delete" && external && tty) {
          const agySessionId = agent.agent === "agy" ? await exitAntigravity(tty) : undefined;
          if (agySessionId) rememberAgyTranscript(sid, agySessionId);
          const override = sessionModelOverride.get(sid);
          rememberAgentResume(sid, override && override.at > agent.switchedAtMs ? override.model : undefined, agySessionId);
        } else if (mode !== "delete" && !external && pid && pid > 0 && jsonlPath) {
          const model = claudeResumeModel(sid, await readStatus(jsonlPath));
          if (model) {
            sessionModelOverride.set(sid, { model, at: Date.now() });
            saveSessionModels();
          }
        }
        // Диагностический лог — юзер жаловался что "сессии сами уходят в спячку". Логирование
        // тут даст ответ: если строка [/close ... mode=sleep] есть в out.log за момент смерти —
        // это был явный клик юзера. Если нет — процесс упал сам (диагностика через death log).
        const ua = (req.headers.get("user-agent") || "").slice(0, 80);
        console.log(`[/close] sid=${sid.slice(0,8)} mode=${mode} pid=${pid ?? "?"} tty=${tty ?? "?"} cwd="${meta?.cwd ?? "?"}" ua="${ua}"`);
        // 1. Сначала убить claude pid — иначе Terminal покажет диалог «закрыть вкладку с запущенным процессом?» и tab останется
        if (pid && pid > 0) {
          try { process.kill(pid, "SIGTERM"); } catch {}
          await new Promise(r => setTimeout(r, 300));
          // Если не отвалился — SIGKILL
          try { process.kill(pid, 0); /* check alive */ try { process.kill(pid, "SIGKILL"); } catch {} } catch {}
        }
        // 2. Закрыть вкладку preferred-терминала: exit для shell, потом close (без диалога «процесс запущен»)
        if (tty) {
          const term = preferredTerm();
          // ВАЖНО: s и t в repeat — ссылки по номеру («сессия 1 вкладки 8»), а не по самой
          // вкладке. После exit терминал сам закрывает вкладку, номер 8 переходит к соседней,
          // и следующий close закрывал ЕЁ (поймано 04.11.2026 на тестовых вкладках). Поэтому
          // после exit вкладка ищется заново: в iTerm по unique id, в Terminal — по tty.
          const script = term === "iTerm2" ? itermExitAndCloseScript(`(tty of s) is "/dev/${tty}"`) : `tell application "Terminal"
  set found to false
  repeat with w in windows
    repeat with t in tabs of w
      try
        if (tty of t) is "/dev/${tty}" then
          do script "exit" in t
          set found to true
          exit repeat
        end if
      end try
    end repeat
    if found then exit repeat
  end repeat
  if not found then return "not-found"
  delay 0.4
  repeat with w in windows
    repeat with t in tabs of w
      try
        if (tty of t) is "/dev/${tty}" then
          close t saving no
          return "ok"
        end if
      end try
    end repeat
  end repeat
  return "ok"
end tell`;
          // Не spawnSync: внутри do script + delay + close, и при занятой вкладке
          // это вешало весь дашборд до таймаута AppleEvent.
          await osaRun(["osascript", "-e", script]);
        }
        if (external) setSessionAgentState(sid, { ...agent, tty: null, pid: undefined });
        if (mode !== "delete" && meta?.cwd && meta.title && /^[0-9a-f-]{36}$/i.test(sid)) {
          try { await syncSessionArchive(sid, meta.title, meta.cwd, meta.jsonlPath, true); }
          catch (error) { console.warn("[archive] закрытие", sid.slice(0, 8), error instanceof Error ? error.message : String(error)); }
        }
        const info = { cwd: meta?.cwd, title: meta?.title };
        if (mode === "delete") {
          // Удаляем jsonl и НЕ добавляем в hiddenSids — иначе карточка
          // остаётся висеть в «Закрытых сессиях» с кнопкой Восстановить,
          // но восстанавливать уже нечего (jsonl нет). Заодно чистим
          // старую запись hidden если пользователь удаляет уже скрытую сессию.
          if (jsonlPath) { try { await unlink(jsonlPath); } catch {} }
          if (agent?.standalone) forgetSessionAgent(sid);
          hiddenSids.delete(sid);
          await saveHiddenSids();
        } else if (mode === "sleep") {
          // sleep: процесс убит, tab закрыт, jsonl цел, hiddenSids не тронут.
          // Карточка остаётся в welcome-grid как «мёртвая» → бейдж «спит» + кнопка «Разбудить».
          // Восстановление через существующий /api/restore (тот же путь что для упавших-самостоятельно).
          hiddenSids.delete(sid);  // если раньше была в hidden — вернём на welcome-grid
          await saveHiddenSids();
        } else {
          hiddenSids.set(sid, info);
          await saveHiddenSids();
        }
        return Response.json({ ok: true, mode });
      } finally {
        closingSessions.delete(sid);
      }
    }
    const unhideMatch = url.pathname.match(/^\/api\/session\/([^/]+)\/unhide$/);
    if (unhideMatch && req.method === "POST") {
      const sid = unhideMatch[1];
      const body = await req.json().catch(() => ({})) as { restore?: boolean };
      const info = hiddenSids.get(sid);
      // Если попросили restore — продолжить сессию в терминале.
      if (body.restore && info?.cwd) {
        const r = await restoreSession(sid, info.cwd, info.title ?? undefined);
        if (!r.ok) return Response.json({ ok: false, error: r.error }, { status: 500 });
      }
      hiddenSids.delete(sid);
      await saveHiddenSids();
      return Response.json({ ok: true, total: hiddenSids.size });
    }
    if (url.pathname === "/api/hidden-sessions") {
      // Restricted-юзер не видит закрытые/скрытые сессии — у него их быть не может.
      if (isRestrictedUser(authedUser)) return Response.json([]);
      // Обогащаем: если info.title пусто, читаем custom-title из jsonl, плюс
      // добавляем preview первого user-сообщения — иначе безымянные Claude.app-
      // сессии в UI сливаются в кучу неотличимых строчек.
      const enriched = await Promise.all([...hiddenSids].map(async ([sid, info]) => {
        const state = getSessionAgentState(sid);
        const standalone = state?.standalone ? state : undefined;
        let title = info.title || standalone?.dashboardTitle || "";
        let preview = "";
        let hasJsonl = false;
        try {
          const dirs = await readdir(PROJECTS_DIR);
          for (const d of dirs) {
            const path = join(PROJECTS_DIR, d, sid + ".jsonl");
            try {
              await stat(path);
              hasJsonl = true;
              if (!title) title = (await getTitle(path)) || "";
              const head = await readHead(path, 16 * 1024);
              for (const line of head.split("\n")) {
                if (!line.trim().startsWith("{")) continue;
                try {
                  const rec = JSON.parse(line);
                  if (rec.type === "user") {
                    const c = rec.message?.content;
                    let txt = typeof c === "string" ? c : (Array.isArray(c) ? c.filter((x: any) => x?.type === "text").map((x: any) => x.text || "").join("") : "");
                    txt = txt.trim();
                    if (txt && !txt.startsWith("<command-") && !txt.startsWith("<system-reminder") && !txt.startsWith("/")) {
                      preview = txt.replace(/\s+/g, " ").slice(0, 80);
                      break;
                    }
                  }
                } catch {}
              }
              break;
            } catch {}
          }
        } catch {}
        return { sid, ...info, cwd: info.cwd || standalone?.cwd, title, preview, canRestore: hasJsonl || !!standalone };
      }));
      // Прямые CLI-сессии восстанавливаются по сохранённому состоянию карточки.
      // Удаляем запись только когда нет ни этого состояния, ни журнала Claude.
      const stale = enriched.filter(e => !e.canRestore);
      if (stale.length > 0) {
        for (const s of stale) hiddenSids.delete(s.sid);
        await saveHiddenSids();
        console.log(`[hidden-sessions] cleaned ${stale.length} stale entries`);
      }
      return Response.json(enriched.filter(e => e.canRestore).map(({ canRestore, ...rest }) => rest));
    }
    if (url.pathname === "/api/check-existing" && req.method === "GET") {
      const cwdRaw = (url.searchParams.get("cwd") || "").trim();
      if (!cwdRaw) return Response.json({ exists: false });
      const cwd = cwdRaw.startsWith("~") ? cwdRaw.replace(/^~/, homedir()) : cwdRaw;
      try {
          const encoded = cwd.replace(/[^a-zA-Z0-9]/g, "-");
          const projectDir = join(PROJECTS_DIR, encoded);
          const files = await readdir(projectDir).catch(() => [] as string[]);
          const livePidSids = new Set((await gatherPidInfos()).map(p => p.sessionId).filter(Boolean));
          const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
          let best: { sid: string; mtime: number; hasLivePid: boolean } | null = null;
          for (const f of files) {
            if (!f.endsWith(".jsonl")) continue;
            const sid = f.replace(/\.jsonl$/, "");
            try {
              const filePath = join(projectDir, f);
              const st = await stat(filePath);
              if (st.mtimeMs < cutoff) continue;
              const head = await readHead(filePath, 16 * 1024);
              const lines = head.split("\n").filter(l => l.trim().startsWith("{"));
              let hasRealUserMsg = false;
              for (const line of lines) {
                try {
                  const r = JSON.parse(line);
                  if (r.type !== "user") continue;
                  const c = r.message?.content;
                  const text = typeof c === "string" ? c : (Array.isArray(c) ? c.filter((x: any) => x?.type === "text").map((x: any) => x.text || "").join("") : "");
                  if (text.trim() && !text.startsWith("<command-") && !text.startsWith("<system-reminder")) { hasRealUserMsg = true; break; }
                } catch {}
              }
              if (!hasRealUserMsg) continue;
              const hasLivePid = livePidSids.has(sid);
              if (!best || st.mtimeMs > best.mtime) best = { sid, mtime: st.mtimeMs, hasLivePid };
            } catch {}
          }
          if (!best) return Response.json({ exists: false });
          // Достанем title (если есть)
          let title: string | null = null;
          try {
            const jsonlPath = join(projectDir, best.sid + ".jsonl");
            title = await getTitleCached(best.sid, jsonlPath);
          } catch {}
          return Response.json({ exists: true, sid: best.sid, title, hasLivePid: best.hasLivePid });
        } catch { return Response.json({ exists: false }); }
      }
      if (url.pathname === "/api/session/new" && req.method === "POST") {
        const body = await req.json().catch(() => ({})) as { name?: string; cwd?: string; remoteControl?: boolean; agent?: string };
        const name = String(body.name ?? "").trim();
        const cwdRaw = String(body.cwd ?? "").trim() || "~";
        let rc = !!body.remoteControl;
        const agent = body.agent ?? "claude";
        if (!isValidAgent(agent)) return Response.json({ error: "Неизвестный агент" }, { status: 400 });
        if (!name) return Response.json({ error: "Название обязательно" }, { status: 400 });
        if (!/^[\p{L}\p{N} _.\-]+$/u.test(name)) return Response.json({ error: "Название содержит недопустимые символы" }, { status: 400 });
        const expandedCwd = cwdRaw.startsWith("~") ? cwdRaw.replace(/^~/, homedir()) : cwdRaw;
        if (agent !== "claude" && !expandedCwd.startsWith("/")) {
          return Response.json({ error: "Укажи абсолютный путь к папке проекта" }, { status: 400 });
        }
        const cwd = agent === "claude" ? expandedCwd : resolve(expandedCwd);
        if (agent !== "claude") {
          if ((existsSync(cwd) && !automationAllowedIn(cwd)) || cwd === homedir()) {
            return Response.json({ error: "Для автоматического режима нужна отдельная папка проекта" }, { status: 400 });
          }
          try { checkAgentExecutable(agent); } catch (error) {
            return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 400 });
          }
        }
        // Ищем существующий jsonl в этой папке БЕЗ живого Terminal-pid — берём для resume.
        // Так подхватываем desktop-сессии (или прошлые терминальные, которые закрыли).
        let resumeSid: string | null = null;
        try {
          if (agent === "claude") {
          const encoded = cwd.replace(/[^a-zA-Z0-9]/g, "-");
          const projectDir = join(PROJECTS_DIR, encoded);
          const files = await readdir(projectDir).catch(() => [] as string[]);
          const livePidSids = new Set((await gatherPidInfos()).map(p => p.sessionId).filter(Boolean));
          const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;  // не старее 30 дней
          let best: { sid: string; mtime: number } | null = null;
          for (const f of files) {
            if (!f.endsWith(".jsonl")) continue;
            const sid = f.replace(/\.jsonl$/, "");
            if (livePidSids.has(sid)) continue;
            try {
              const filePath = join(projectDir, f);
              const st = await stat(filePath);
              if (st.mtimeMs < cutoff) continue;
              // Проверка содержимого: пропускаем jsonl без реальных user-сообщений
              const head = await readHead(filePath, 16 * 1024);
              const lines = head.split("\n").filter(l => l.trim().startsWith("{"));
              let hasRealUserMsg = false;
              for (const line of lines) {
                try {
                  const r = JSON.parse(line);
                  if (r.type !== "user") continue;
                  const c = r.message?.content;
                  const text = typeof c === "string" ? c : (Array.isArray(c) ? c.filter((x: any) => x?.type === "text").map((x: any) => x.text || "").join("") : "");
                  if (text.trim() && !text.startsWith("<command-") && !text.startsWith("<system-reminder")) {
                    hasRealUserMsg = true;
                    break;
                  }
                } catch {}
              }
              if (!hasRealUserMsg) continue;
              if (!best || st.mtimeMs > best.mtime) best = { sid, mtime: st.mtimeMs };
            } catch {}
          }
          if (best) resumeSid = best.sid;
        }
      } catch {}
      // Если resume — автоматически включаем /remote-control, чтобы terminal + Claude.app + dashboard
      // могли работать в тандеме на одной сессии (как ты просил).
      if (resumeSid) rc = true;
      // Защита: если для resumeSid уже есть живой терминальный pid — отказ (нельзя дублировать)
      if (resumeSid) {
        const livePids = await gatherPidInfos();
        if (livePids.some(p => p.tty && (p.sessionId === resumeSid || p.resumeSid === resumeSid)) || await verifyExternalTty(resumeSid)) {
          return Response.json({ error: "Эта сессия уже открыта в терминале — нельзя дублировать. Открой её карточку в дашборде." }, { status: 409 });
        }
      }
      // Каждая сессия живёт в своей папке со своим CLAUDE.md — иначе рабочие файлы
      // расползаются по диску, а при удалении jsonl (Claude Code чистит их по
      // cleanupPeriodDays) от сессии не остаётся вообще ничего. CLAUDE.md автозагружается
      // при каждом старте и служит постоянной базой знаний, переживающей потерю переписки.
      try {
        if (!existsSync(cwd)) {
          await mkdir(cwd, { recursive: true });
          console.log(`[new-session] создана папка ${cwd}`);
        }
        const mdPath = join(cwd, "CLAUDE.md");
        if (!existsSync(mdPath)) {
          const today = new Date().toLocaleDateString("ru-RU");
          await Bun.write(mdPath, [
            `# CLAUDE.md — ${name}`,
            ``,
            `Автозагружается при старте сессии в этом cwd. Глобальные правила — \`~/.claude/CLAUDE.md\`.`,
            ``,
            `**Создана:** ${today}`,
            ``,
            `## Что это за сессия`,
            ``,
            `_TODO: одной строкой — чем занимаемся._`,
            ``,
            `## ⚠️ Правило хранения файлов`,
            ``,
            `**Все файлы этой сессии лежат только в этой папке.**`,
            ``,
            `- Новая тема → новая подпапка здесь, не где-то ещё на диске.`,
            `- **Не сохранять рабочие файлы в \`/tmp/\`** — оттуда они пропадают.`,
            `  \`/tmp/cc-dashboard/\` — только для скриншотов и разовых вложений.`,
            `- Файлы от пользователя класть сюда, а не в Downloads.`,
            ``,
            `## Текущее состояние`,
            ``,
            `_TODO: что работает, что сломано, что в процессе — с датой._`,
            ``,
            `## Ключевые факты`,
            ``,
            `_TODO: IP, порты, пути, версии, найденные настройки; где лежат файлы и скрипты, как их запустить и проверить._`,
            ``,
            `## Решения пользователя`,
            ``,
            `_TODO: что решили и почему; особенно «не делать X» и «отсечено, не предлагать снова»._`,
            ``,
            `## Что уже решено`,
            ``,
            `_TODO: после каждого нетривиального дебага — 2-3 строки: что было, что пробовали и не сработало, как починили._`,
            ``,
            `## Открытые вопросы`,
            ``,
            `_TODO: незакрытые задачи и что ждёт пользователя. Закрытые — удалять._`,
            ``,
            `---`,
            ``,
            `**Правило ведения:** обновлять этот файл по ходу работы, не откладывая.`,
            `Пиши его как передачу дел: чат могут перенести в Codex или в новую сессию,`,
            `и новый агент увидит только файлы — прочитав этот, он должен продолжить без вопросов.`,
            ``,
            `Общая переписка сохраняется дашбордом в \`_история_сессии/CC Dash — <ID карточки>.md\`.`,
            `При продолжении прочитай состояние и конец переписки в этом архиве. \`AGENTS.md\` рядом —`,
            `симлинк на этот файл для Codex, его не трогать.`,
            ``,
          ].join("\n"));
          console.log(`[new-session] создан CLAUDE.md в ${cwd}`);
        }
      } catch (e) {
        console.error(`[new-session] не удалось подготовить папку ${cwd}:`, e);
      }
      console.log(`[new-session] cwd=${cwd} resume=${resumeSid || "(new)"} rc=${rc}`);
      if (agent !== "claude") {
        try {
          if (!automationAllowedIn(cwd)) throw new Error("Не удалось открыть отдельную папку проекта");
          ensureAgentsMd(cwd);
          const sid = randomUUID();
          const archivePath = await syncSessionArchive(sid, name, cwd, "", true);
          const marker = newSessionArchiveMarker();
          const prompt = `Ознакомься с правилами в CLAUDE.md в рабочей папке. Единый архив сессии: ${archivePath}. Жди первого задания пользователя. ${marker}`;
          const startedAt = Date.now();
          const tty = await openRestoreTab(agentLaunchCommand(agent, cwd, { prompt }));
          const pid = await waitForAgentProcess(tty, agent);
          if (!pid) throw new Error(`${AGENTS[agent].label} не запустился. Подробности во вкладке терминала`);
          setSessionAgentState(sid, {
            agent, cwd, tty, pid, standalone: true, dashboardTitle: name,
            archivePath, agyMarker: agent === "agy" ? marker : undefined,
            archiveMarker: agent === "agy" ? undefined : marker,
            switchedAt: new Date(startedAt).toISOString(), switchedAtMs: startedAt, launchedAtMs: startedAt,
          });
          sessionMeta.set(sid, { cwd, tty, pid, title: name, jsonlPath: "" });
          if (agent === "kimi") sendKimiStartupPrompt(sid, controlTerminal, true);
          return Response.json({ ok: true, sessionId: sid });
        } catch (error) {
          return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500 });
        }
      }
      try {
        const sid = resumeSid ?? randomUUID();
        const jsonl = resumeSid ? join(PROJECTS_DIR, encodeSlug(cwd), resumeSid + ".jsonl") : "";
        const archivePath = await syncSessionArchive(sid, name, cwd, jsonl, true);
        const startedAt = Date.now();
        const command = agentLaunchCommand("claude", cwd, {
          sessionId: resumeSid ?? undefined, newClaudeId: resumeSid ? undefined : sid, nativeRemoteControl: rc, title: name,
        });
        const tty = await openRestoreTab(command, !resumeSid);
        const pid = await waitForAgentProcess(tty, "claude");
        if (!pid) throw new Error("Claude не запустился. Подробности во вкладке терминала");
        setSessionAgentState(sid, {
          agent: "claude", cwd, tty, pid, standalone: !resumeSid, dashboardTitle: name,
          archivePath, archiveSources: jsonl ? [{ agent: "claude", path: jsonl }] : [],
          switchedAt: new Date(startedAt).toISOString(), switchedAtMs: startedAt, launchedAtMs: startedAt,
        });
        sessionMeta.set(sid, { cwd, tty, pid, title: name, jsonlPath: jsonl });
        return Response.json({ ok: true, sessionId: sid });
      } catch (error) {
        return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500 });
      }
    }
    if (url.pathname === "/api/archived-sessions") {
      // Restricted-юзер не видит архивные сессии — это всегда чужие jsonl.
      if (isRestrictedUser(authedUser)) return Response.json([]);
      // Все jsonl старше FRESH_MS, без живого pid → архив. Lazy-loaded по нажатию.
      // Кэш 30с чтобы не сканировать диск при каждом тыке.
      const ARCH_TTL = 30_000;
      const cached = (globalThis as any).__archCache as { at: number; data: any[] } | undefined;
      if (cached && Date.now() - cached.at < ARCH_TTL) {
        return Response.json(cached.data);
      }
      const now = Date.now();
      const livePids = await gatherPidInfos();
      const liveSids = new Set(livePids.map(p => p.sessionId).filter(Boolean));
      // Также исключаем sids которые уже видны в welcome-grid как мёртвые/спящие —
      // иначе одна и та же сессия дублируется (в welcome-grid как «спит» + в архиве
      // как Claude.app-сессия). Пример: Travels — процесс мёртв, isHeadlessOrSidechain
      // = false (нет queue-operation в первых 10 записях), поэтому snapshot показывает
      // её в welcome-grid. Но qo=16 в файле → пропустил бы в архив без этого фильтра.
      const snapshotSids = new Set((await snapshot()).map(s => s.sessionId));
      const arch: { sid: string; path: string; mtime: number }[] = [];
      try {
        const dirs = await readdir(PROJECTS_DIR);
        for (const d of dirs) {
          const projectDir = join(PROJECTS_DIR, d);
          const files = await readdir(projectDir).catch(() => [] as string[]);
          for (const f of files) {
            if (!f.endsWith(".jsonl")) continue;
            const sid = f.replace(/\.jsonl$/, "");
            if (liveSids.has(sid)) continue;
            if (snapshotSids.has(sid)) continue;  // уже в welcome-grid — не дублируем в архив
            // Скрытые пользователем sids не показываем ни в основном списке (см. snapshot),
            // ни в архиве — иначе они возвращаются каждый раз, когда Claude.app пере-
            // открывает связанный CLI-инстанс и jsonl становится «свежим» Desktop-стилем.
            if (hiddenSids.has(sid)) continue;
            const filePath = join(projectDir, f);
            try {
              const st = await stat(filePath);
              // Считаем queue-operation вхождения — стандартный маркер Claude.app-взаимодействия.
              // - qo == 0: чистая Terminal-CLI сессия. Применяем FRESH_MS чтобы не дублировать
              //   основной список.
              // - qo == 1..2: headless `claude --print` (run.py и подобные). Скрипт-запуск,
              //   пропускаем — юзеру этот шум не нужен.
              // - qo >= 3: сессия хоть раз касалась Claude.app (либо чат оттуда, либо peer-
              //   protocol в Terminal-сессию). Показываем в архиве независимо от возраста.
              const proc = Bun.spawn(["grep", "-c", '"queue-operation"', filePath], { stdout: "pipe", stderr: "ignore" });
              const qoText = await new Response(proc.stdout).text();
              const qo = parseInt(qoText.trim(), 10) || 0;
              if (qo === 1 || qo === 2) continue;
              if (qo === 0 && now - st.mtimeMs < FRESH_MS) continue;
              arch.push({ sid, path: filePath, mtime: st.mtimeMs });
            } catch {}
          }
        }
      } catch (e) {
        return Response.json({ error: String(e) }, { status: 500 });
      }
      arch.sort((a, b) => b.mtime - a.mtime);
      // Ограничиваем 300 самыми свежими — иначе UI повиснет на тысячах
      const limited = arch.slice(0, 300);
      // Для каждого: вытащим cwd, customTitle и preview (первое user-сообщение)
      const result = await Promise.all(limited.map(async (j) => {
        let cwd = "";
        let title: string | null = null;
        let preview = "";
        try {
          const head = await readHead(j.path, 16 * 1024);
          const lines = head.split("\n").filter(l => l.trim().startsWith("{"));
          for (const line of lines) {
            try {
              const rec = JSON.parse(line);
              if (!cwd && typeof rec.cwd === "string" && rec.cwd.startsWith("/")) cwd = rec.cwd;
              // первое user-сообщение с реальным текстом (не tool_result, не slash)
              if (!preview && rec.type === "user") {
                const c = rec.message?.content;
                let txt = typeof c === "string" ? c : (Array.isArray(c) ? c.filter((x: any) => x?.type === "text").map((x: any) => x.text || "").join("") : "");
                txt = txt.trim();
                if (txt && !txt.startsWith("<command-") && !txt.startsWith("<system-reminder") && !txt.startsWith("/")) {
                  preview = txt.replace(/\s+/g, " ").slice(0, 120);
                }
              }
              if (cwd && preview) break;
            } catch {}
          }
          title = await getTitle(j.path);
        } catch {}
        if (!cwd) {
          const encoded = j.path.split("/").slice(-2, -1)[0] || "";
          cwd = encoded.startsWith("-") ? "/" + encoded.slice(1).replace(/-/g, "/") : encoded;
        }
        const ts = new Date(j.mtime).toISOString();
        return {
          sid: j.sid,
          cwd,
          cwdLabel: cwd.replace(homedir(), "~"),
          title: title ?? "",
          preview,
          lastActivity: ts,
          lastActivityRel: relTime(ts),
        };
      }));
      // Сортировка: сначала с title (юзер их знает), потом без — внутри групп по mtime DESC.
      result.sort((a, b) => {
        const aN = a.title ? 0 : 1, bN = b.title ? 0 : 1;
        if (aN !== bN) return aN - bN;
        return new Date(b.lastActivity).getTime() - new Date(a.lastActivity).getTime();
      });
      (globalThis as any).__archCache = { at: Date.now(), data: result };
      return Response.json(result);
    }
    // Реанимация главной CC Dash-сессии. Аналог .command-файла на Desktop,
    // но через дашборд — если он живой, лучше воспользоваться этим (файл — крайний fallback).
    // Читает mainSessionSid из ~/.cc-dashboard/main-session.json и запускает claude --resume
    // в preferred-терминале. GET — вернуть статус (можно/нельзя). POST — реально запустить.
    if (url.pathname === "/api/main-session/revive") {
      if (isRestrictedUser(authedUser)) return Response.json({ error: "forbidden" }, { status: 403 });
      if (!mainSessionSid) return Response.json({ ok: false, error: "no-main", message: "Главная сессия не назначена. Добавь в ~/.cc-dashboard/main-session.json." }, { status: 404 });
      // Проверить не жив ли уже — иначе получим дубль процесса
      const livePids = await gatherPidInfos();
      const alive = livePids.some(p => p.tty && (p.sessionId === mainSessionSid || p.resumeSid === mainSessionSid))
        || !!await verifyExternalTty(mainSessionSid);
      if (req.method === "GET") {
        return Response.json({ ok: true, sid: mainSessionSid, alive, term: preferredTerm() });
      }
      if (req.method !== "POST") return new Response("method not allowed", { status: 405 });
      if (alive) return Response.json({ error: "already-alive", message: "CC Dash уже запущена — реанимация не нужна." }, { status: 409 });
      // Найти правильный cwd для sid (обычно /Users/<user> или папка проекта)
      const cwd = await findSlugCwdForSid(mainSessionSid, homedir());
      console.log(`[revive-main] sid=${mainSessionSid.slice(0,8)} cwd=${cwd} term=${preferredTerm()}`);
      const r = await restoreSession(mainSessionSid, cwd, "CC Dash");
      if (!r.ok) return Response.json({ error: r.error }, { status: 500 });
      return Response.json({ ok: true, sid: mainSessionSid, term: preferredTerm() });
    }
    if (url.pathname === "/api/restore" && req.method === "POST") {
      // Restricted-юзер не может восстанавливать архивные сессии — это создание процесса.
      if (isRestrictedUser(authedUser)) return Response.json({ error: "forbidden" }, { status: 403 });
      const body = await req.json().catch(() => ({})) as { sessionId?: string; cwd?: string; title?: string };
      const sid = String(body.sessionId ?? "").trim();
      const cwd = String(body.cwd ?? "").trim();
      const title = String(body.title ?? "").trim();
      if (!sid || !cwd) return Response.json({ error: "missing sessionId or cwd" }, { status: 400 });
      if (!/^[0-9a-f-]+$/i.test(sid)) return Response.json({ error: "bad sessionId" }, { status: 400 });
      // Защита от double-click «Разбудить»: если для этого sid уже есть живой claude-процесс —
      // не запускаем второй. Без этого два процесса пишут в один jsonl и в дашборде появляются
      // 2 карточки с одним title (случай Автоматизация 2026-08-22).
      const livePids = await gatherPidInfos();
      if (livePids.some(p => p.tty && (p.sessionId === sid || p.resumeSid === sid))) {
        console.log(`[/restore] REJECT sid=${sid.slice(0,8)} — уже есть живой claude-процесс`);
        return Response.json({ error: "already-alive", message: "Сессия уже открыта — обнови страницу дашборда." }, { status: 409 });
      }
      // Защита от инъекции в AppleScript (хотя через argv безопасно, дополнительный фильтр)
      const cleanTitle = title.replace(/[\r\n"]/g, "").slice(0, 80);
      console.log(`[/restore] sid=${sid.slice(0,8)} cwd="${cwd}"`);
      const r = await restoreSession(sid, cwd, cleanTitle || undefined);
      if (!r.ok) return Response.json({ error: r.error }, { status: 500 });
      return Response.json({ ok: true });
    }

    const switchAgentMatch = url.pathname.match(/^\/api\/session\/([^/]+)\/switch-agent$/);
    if (switchAgentMatch && req.method === "POST") {
      if (isRestrictedUser(authedUser)) return Response.json({ error: "forbidden" }, { status: 403 });
      const sid = switchAgentMatch[1];
      const selfId = await getSelfSessionId();
      if (selfId && sid === selfId) {
        return Response.json({ error: "Нельзя переключить свою собственную сессию" }, { status: 400 });
      }
      const meta = sessionMeta.get(sid);
      if (!meta) return Response.json({ error: "session not found" }, { status: 404 });
      const liveTty = await verifiedTty(sid);
      if (!liveTty) return Response.json({ error: "no tty — переключение возможно только для живых терминальных сессий" }, { status: 400 });
      const body = await req.json().catch(() => ({})) as { agent?: string };
      const targetAgent = String(body.agent ?? "").trim().toLowerCase();
      if (!isValidAgent(targetAgent)) {
        return Response.json({ error: "unknown agent: " + targetAgent }, { status: 400 });
      }
      if (switchingSessions.has(sid) || closingSessions.has(sid) || restoringSessions.has(sid)) {
        return Response.json({ error: "Сессия уже переключается, закрывается или запускается" }, { status: 409 });
      }
      switchingSessions.add(sid);
      try {
        const title = (meta.jsonlPath ? await getTitleCached(sid, meta.jsonlPath) : null) ?? meta.title ?? "";
        const savedModel = sessionModelOverride.get(sid)?.model;
        console.log(`[/switch-agent sid=${sid.slice(0, 8)} tty=${liveTty}] -> ${targetAgent}`);
        const r = await switchAgentInTerminal({
          sid,
          targetAgent,
          liveTty,
          cwd: meta.cwd,
          title,
          jsonlPath: meta.jsonlPath,
          savedClaudeModel: savedModel,
          deps: { controlTerminal, sendRawKey, preferredTerm, readTerminalContents: ttys => {
            tuiContentsCache.at = 0;
            return readAllTerminalContents(ttys);
          } },
        });
        if (!r.ok) return Response.json({ error: r.error ?? "switch failed" }, { status: 500 });
        return Response.json({ ok: true, agent: r.agent });
      } finally {
        switchingSessions.delete(sid);
      }
    }

    if (url.pathname === "/api/transcribe" && req.method === "POST") {
      try {
        const formData = await req.formData();
        const file = formData.get("audio");
        if (!(file instanceof File)) {
          return Response.json({ error: "no audio" }, { status: 400 });
        }
        const tag = randomBytes(4).toString("hex");
        const ext = file.name.includes(".") ? file.name.split(".").pop()!.slice(0, 5) : "webm";
        const audioPath = join(UPLOAD_DIR, `voice-${tag}.${ext}`);
        await Bun.write(audioPath, file);
        const audioStat = await stat(audioPath);
        console.log(`[/transcribe] received ${audioPath} (${audioStat.size} bytes, type=${file.type})`);

        // Convert webm/opus → wav 16kHz mono PCM via ffmpeg (whisper handles raw audio more reliably)
        const wavPath = join(UPLOAD_DIR, `voice-${tag}.wav`);
        const ffmpegProc = Bun.spawn(
          ["ffmpeg", "-y", "-i", audioPath, "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", wavPath],
          { stdout: "pipe", stderr: "pipe" }
        );
        const ffmpegErr = await new Response(ffmpegProc.stderr).text();
        await ffmpegProc.exited;
        let wavStat;
        try { wavStat = await stat(wavPath); } catch {
          console.log(`[/transcribe] ffmpeg failed:\n${ffmpegErr.slice(-800)}`);
          return Response.json({ error: "ffmpeg не сконвертировал", stderr: ffmpegErr.slice(-500) }, { status: 500 });
        }
        console.log(`[/transcribe] wav ${wavStat.size} bytes`);

        const outDir = join(UPLOAD_DIR, `whisper-${tag}`);
        await mkdir(outDir, { recursive: true });
        // Предпочитаем large-v3-turbo (1.5GB, заметно точнее на русском со специфической
        // лексикой), fallback на base. Initial prompt — словарь пользовательских терминов,
        // помогает модели не угадывать профессиональный жаргон.
        const modelsDir = join(homedir(), ".cc-dashboard", "whisper-models");
        const preferredModels = ["ggml-large-v3-turbo.bin", "ggml-medium.bin", "ggml-small.bin", "ggml-base.bin"];
        let modelPath = join(modelsDir, "ggml-base.bin");
        for (const m of preferredModels) {
          const p = join(modelsDir, m);
          if (existsSync(p)) { modelPath = p; break; }
        }
        const initialPrompt = "Claude Code, дашборд, runtime, jsonl, sessionId, watchdog, GitHub, push, commit, deploy, репозиторий. Кристина, Николь, kid-dash, kid dash, дашборд. Касса парковки, оффлайн касса, 2ATM, два АТМ, шиномонтаж, табло автомоек, мойка, бридж, OpentAM, RUNBOOK, RELEASE.json. Selective scrape, headless, snapshot, Spotlight, mdfind, idleTimeout, hysteresis, claude metadata, Bun, AppleScript.";
        const outPrefix = join(outDir, "out");
        const t0 = Date.now();
        // threads = количество CPU ядер (вместо дефолтных 4 — у M-чипов 8-14 ядер)
        const cpuCount = navigator?.hardwareConcurrency ?? 8;
        const proc = Bun.spawn(
          ["whisper-cli", "-m", modelPath, "-l", "ru", "-otxt", "-nt", "-np",
           "-t", String(cpuCount), "-of", outPrefix, "--prompt", initialPrompt, wavPath],
          { stdout: "pipe", stderr: "pipe" }
        );
        const [stdout, stderr] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
        ]);
        await proc.exited;
        const txtPath = `${outPrefix}.txt`;
        let text = "";
        try { text = (await Bun.file(txtPath).text()).trim(); } catch {}
        const dur = Date.now() - t0;
        if (!text) {
          console.log(`[/transcribe FAIL ${dur}ms] size=${audioStat.size} type=${file.type}\nSTDOUT: ${stdout}\nSTDERR: ${stderr}`);
          // Keep audioPath for debugging
          return Response.json({
            error: "whisper не выдал текст",
            audio_size: audioStat.size,
            audio_type: file.type,
            kept_at: audioPath,
            stderr: stderr.slice(0, 1500),
          }, { status: 500 });
        }
        console.log(`[/transcribe OK ${dur}ms size=${audioStat.size}] "${text.slice(0,80)}"`);
        try { await unlink(audioPath); } catch {}
        try { await unlink(wavPath); } catch {}
        try {
          for (const f of await readdir(outDir)) await unlink(join(outDir, f));
        } catch {}
        return Response.json({ text });
      } catch (e: any) {
        return Response.json({ error: String(e?.message ?? e) }, { status: 500 });
      }
    }

    // Serve files uploaded to UPLOAD_DIR (for clickable @-references in chat).
    // Only filenames — no path traversal. Files are in /tmp/cc-dashboard/ with random-tag names.
    const fileMatch = url.pathname.match(/^\/api\/file\/(.+)$/);
    if (fileMatch) {
      const name = decodeURIComponent(fileMatch[1]);
      if (name.includes("/") || name.includes("..") || name.startsWith(".")) {
        return new Response("forbidden", { status: 403 });
      }
      const filePath = join(UPLOAD_DIR, name);
      try {
        const file = Bun.file(filePath);
        if (!(await file.exists())) return new Response("not found", { status: 404 });
        const headers: Record<string, string> = { "content-disposition": `inline; filename="${name.replace(/"/g, "")}"` };
        if (file.type) headers["content-type"] = file.type;
        return new Response(file, { headers });
      } catch { return new Response("not found", { status: 404 }); }
    }

    if (url.pathname === "/api/pick-folder" && req.method === "POST") {
      // Открываем нативный Finder picker папок на той машине, где работает сервер.
      // Возвращаем выбранный POSIX path. Если пользователь нажал Cancel — { cancelled: true }.
      // В диалоге Finder есть нативная кнопка «New Folder» — пользователь может создать прямо там.
      const script = `try
        tell application "Finder" to activate
      end try
      try
        set f to choose folder with prompt "Выбери рабочую папку"
        return POSIX path of f
      on error errMsg number errNum
        if errNum is -128 then
          return "CANCELLED"
        else
          error errMsg number errNum
        end if
      end try`;
      const proc = Bun.spawn(["osascript", "-e", script], { stdout: "pipe", stderr: "pipe" });
      const [out, err] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);
      await proc.exited;
      const result = out.trim();
      const stderr = err.trim();
      if (result === "CANCELLED") return Response.json({ cancelled: true });
      if (stderr) return Response.json({ error: stderr }, { status: 500 });
      // POSIX path для папки заканчивается на "/", срежем для единообразия
      const path = result.replace(/\/$/, "");
      return Response.json({ path });
    }
    if (url.pathname === "/api/upload" && req.method === "POST") {
      try {
        const formData = await req.formData();
        const file = formData.get("file");
        if (!(file instanceof File)) {
          return Response.json({ error: "no file" }, { status: 400 });
        }
        const safeName = (file.name || "file").replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 80) || "file";
        const tag = randomBytes(4).toString("hex");
        const path = join(UPLOAD_DIR, `${tag}-${safeName}`);
        await Bun.write(path, file);
        console.log(`[/upload] ${path} (${file.size} bytes)`);
        return Response.json({ path, name: file.name, size: file.size });
      } catch (e: any) {
        return Response.json({ error: String(e?.message ?? e) }, { status: 500 });
      }
    }

    // DEBUG: показать сырой TUI-content + результат парсинга для одной tty
    const debugTuiMatch = url.pathname.match(/^\/api\/debug\/tui\/([^/]+)$/);
    if (debugTuiMatch) {
      const tty = debugTuiMatch[1];
      tuiContentsCache = { at: 0, byTty: new Map() };  // bust cache
      // Запустим AppleScript заново и покажем сырой stdout+stderr
      const debugScript = `set sepStart to "|||TTYSTART|||"
set sepEnd to "|||TTYEND|||"
set acc to ""
set winCount to 0
set errLog to ""
tell application "Terminal"
  set winCount to (count of windows)
  repeat with w in windows
    try
      set tabCount to count of tabs of w
      set errLog to errLog & "win-tabs=" & tabCount & ";"
      repeat with t in tabs of w
        try
          set ttyStr to tty of t
          set cont to ""
          try
            set cont to (contents of t) as text
          on error eMsg
            set errLog to errLog & "contents-err:" & eMsg & ";"
          end try
          set acc to acc & sepStart & ttyStr & "|||CONTENT|||" & cont & sepEnd
        on error eMsg
          set errLog to errLog & "tab-err:" & eMsg & ";"
        end try
      end repeat
    on error eMsg
      set errLog to errLog & "win-err:" & eMsg & ";"
    end try
  end repeat
end tell
return acc & "|||DEBUG|||winCount=" & winCount & " errs=" & errLog`;
      const proc = Bun.spawn(["osascript", "-e", debugScript], { stdout: "pipe", stderr: "pipe" });
      const [out, err] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);
      await proc.exited;
      const all = await readAllTerminalContents(new Set([tty]));
      const text = all.get(tty) ?? "";
      const parsed = parseTuiModal(text);
      return Response.json({
        tty,
        rawStdoutLen: out.length,
        rawStdoutHead: out.slice(0, 500),
        rawStdoutTail: out.slice(-500),
        rawStderr: err,
        contentLen: text.length,
        allTtys: [...all.keys()],
        contentTail: text.slice(-3000),
        parsed,
      });
    }

    // Лёгкий status-endpoint: только статус сессии, без чтения jsonl.
    // Фронт вызывает его в feed-полле (каждые 1.5с), чтобы статус панели обновлялся
    // независимо от SSE-стрима (который под нагрузкой задерживается).
    const statusMatch = url.pathname.match(/^\/api\/session\/([^/]+)\/status$/);
    if (statusMatch) {
      const sid = statusMatch[1];
      const meta = sessionMeta.get(sid);
      if (!meta) return Response.json({ error: "session not found" }, { status: 404 });
      const state = getSessionAgentState(sid);
      if (state && state.agent !== "claude") {
        const activity = meta.tty ? readExternalActivity(state) : undefined;
        const waitingForUser = meta.tty && await getTuiQuestion(meta.tty);
        const status = waitingForUser ? "attention" : activity?.status ?? (meta.tty ? "unknown" : "idle");
        return Response.json({ ...activity, status }, { headers: { "cache-control": "no-store" } });
      }
      let claudeStatus: string | undefined;
      let claudeStatusAt: number | undefined;
      let lastBusyAt: number | undefined;
      if (meta.pid > 0) {
        const m = await readPidMetadata(meta.pid);
        if (m) { claudeStatus = m.status; claudeStatusAt = m.updatedAt; }
        // Hysteresis: используем lastBusyAt из cache (pidInfoCache)
        const cached = pidInfoCache.get(meta.pid);
        if (cached?.lastBusyAt) lastBusyAt = cached.lastBusyAt;
        // Обновляем lastBusyAt в cache ТОЛЬКО если metadata свежая. Иначе устаревший busy
        // (мёртвый claude-процесс) вечно держит lastBusyAt свежим → status застревает в "thinking".
        if (claudeStatus === "busy" && cached && claudeStatusAt && (Date.now() - claudeStatusAt < 60_000)) {
          cached.lastBusyAt = Date.now();
        }
      }
      const HYST_MS = 2500;
      const STALE_META_MS = 60_000;  // metadata старше 60с → считаем устаревшей (claude молча умер)
      const now = Date.now();
      // Если claude не обновлял свой metadata > 60с — данные устарели, игнорируем их.
      const metaStale = claudeStatusAt && (now - claudeStatusAt > STALE_META_MS);
      const liveClaudeStatus = metaStale ? undefined : claudeStatus;
      let status = "unknown";
      if (liveClaudeStatus === "busy" || (lastBusyAt && now - lastBusyAt < HYST_MS)) status = "thinking";
      else if (liveClaudeStatus === "idle") {
        const ageMin = (now - (claudeStatusAt ?? 0)) / 60000;
        status = ageMin < 10 ? "waiting" : "idle";
      } else if (meta.jsonlPath) {
        // Fallback на jsonl-эвристику если metadata от claude нет или устарела —
        // иначе залипший metadata будет вечно показывать «thinking».
        const st = await readStatus(meta.jsonlPath);
        if (st?.status) status = st.status;
      }
      return Response.json({ status, claudeStatus, claudeStatusAt }, {
        headers: { "cache-control": "no-store" },
      });
    }

    const messagesMatch = url.pathname.match(/^\/api\/session\/([^/]+)\/messages$/);
    if (messagesMatch) {
      const sid = messagesMatch[1];
      const meta = sessionMeta.get(sid);
      if (!meta) return Response.json({ error: "session not found" }, { status: 404 });
      const msgs = meta.jsonlPath ? await readMessages(meta.jsonlPath) : [];
      const extMsgs = readExternalMessages(sid);
      const clEv = getSessionAgent(sid) === "claude" ? getClaudeEvents(sid) : [];
      if (extMsgs.length || clEv.length) {
        msgs.push(...extMsgs, ...clEv);
        msgs.sort((a, b) => (a.ts || "").localeCompare(b.ts || ""));
      }
      // Если в Terminal-вкладке висит живой AskUserQuestion-модал, которого ещё нет в jsonl,
      // дописываем его в конец фида как фейковую question-запись — чтобы фронт мог отрендерить.
      const liveQ = await getTuiQuestion(meta.tty);
      if (liveQ) {
        // Найдём последний question-msg в фиде
        let lastQIdx = -1;
        for (let i = msgs.length - 1; i >= 0; i--) {
          if ((msgs[i] as any).role === "question") { lastQIdx = i; break; }
        }
        const lastQ = lastQIdx >= 0 ? (msgs[lastQIdx] as any) : null;
        const sameLogical = lastQ && !lastQ.question?.answered && (
          lastQ.question?.question === liveQ.question ||
          lastQ.question?.question?.includes(liveQ.question) ||
          liveQ.question?.includes(lastQ.question?.question || "")
        );
        if (sameLogical) {
          // Заменяем jsonl-версию на TUI — там полные опции (включая «Свой вариант») и реальные описания.
          // Но toolUseId оставляем из jsonl (он стабилен), чтобы DOM data-tool-use-id не дёргался между поллами.
          const stableId = lastQ.question?.toolUseId || liveQ.toolUseId;
          msgs[lastQIdx] = { role: "question" as const, text: liveQ.question, ts: lastQ.ts, question: { ...liveQ, toolUseId: stableId } };
        } else {
          msgs.push({ role: "question" as const, text: liveQ.question, ts: new Date().toISOString(), question: liveQ });
        }
      }
      return new Response(JSON.stringify(msgs), {
        headers: { "content-type": "application/json", "cache-control": "no-store, no-cache, must-revalidate" },
      });
    }

    const focusMatch = url.pathname.match(/^\/api\/session\/([^/]+)\/focus$/);
    if (focusMatch && req.method === "POST") {
      const sid = focusMatch[1];
      const meta = sessionMeta.get(sid);
      if (!meta) return Response.json({ error: "session not found" }, { status: 404 });
      const focusTty = await verifiedTty(sid);
      if (!focusTty) return Response.json({ terminal: "none", error: "no tty (desktop session?)" });
      const { result, stderr } = await controlTerminal(focusTty, "focus");
      return Response.json({ terminal: result, stderr });
    }

    const wakeMatch = url.pathname.match(/^\/api\/session\/([^/]+)\/wake$/);
    if (wakeMatch && req.method === "POST") {
      const sid = wakeMatch[1];
      const meta = sessionMeta.get(sid);
      if (!meta?.tty) return Response.json({ error: "no tty" }, { status: 400 });
      if (!meta.jsonlPath) return Response.json({ error: "no jsonl" }, { status: 400 });
      // Сверяем tty с живым процессом: meta могла устареть после усыпления/переноса вкладки,
      // иначе Esc и пересылка текста уйдут в чужую вкладку.
      const wakeTty = await verifiedTty(sid);
      if (!wakeTty) return Response.json({ error: "no tty" }, { status: 400 });
      // Найти последнее user-сообщение в jsonl и переслать его — это retry, который реально дёрнет API.
      let lastUserText = "";
      try {
        const tail = await readTail(meta.jsonlPath, 256 * 1024);
        const lines = tail.split("\n").filter(l => l.trim().startsWith("{"));
        for (let i = lines.length - 1; i >= 0; i--) {
          try {
            const r = JSON.parse(lines[i]);
            if (r.type !== "user") continue;
            const c = r.message?.content;
            const t = typeof c === "string" ? c : (Array.isArray(c) ? c.filter((x: any) => x?.type === "text" && typeof x.text === "string").map((x: any) => x.text).join("\n") : "");
            if (t && !t.startsWith("<command-") && !t.startsWith("<system-reminder")) { lastUserText = t; break; }
          } catch {}
        }
      } catch {}
      // Перед отправкой проверяем TUI: если там login-prompt / retry-screen,
      // сначала шлём Esc чтобы Claude вернулся в нормальный input — иначе наш
      // текст застрянет в этом модале.
      try {
        const tuiContents = await readAllTerminalContents(new Set([wakeTty]));
        const text = tuiContents.get(wakeTty) ?? "";
        const isStuckScreen = /Press Enter to retry|Esc to cancel|OAuth error|Login|Use [/]login/i.test(text);
        if (isStuckScreen) {
          console.log(`[/wake sid=${sid}] detected stuck screen, sending Esc first`);
          await sendRawKey(wakeTty, "escape");
          await new Promise(r => setTimeout(r, 300));
        }
      } catch (e) {
        console.warn(`[/wake sid=${sid}] tui-probe failed:`, e);
      }
      if (!lastUserText) {
        // Fallback: пустой Enter
        const { result } = await controlTerminal(wakeTty, "send", "");
        return Response.json({ ok: true, terminal: result, fallback: "empty-enter" });
      }
      console.log(`[/wake sid=${sid}] resend last user text="${lastUserText.slice(0, 80)}"`);
      const { result } = await controlTerminal(wakeTty, "send", lastUserText);
      return Response.json({ ok: true, terminal: result, resent: lastUserText.slice(0, 120) });
    }
    // Multi-tab: отправить произвольный текст в указанный tty (для Type something / Свой вариант)
    const typeTextMatch = url.pathname.match(/^\/api\/session\/([^/]+)\/type-text$/);
    if (typeTextMatch && req.method === "POST") {
      const sid = typeTextMatch[1];
      const meta = sessionMeta.get(sid);
      if (!meta?.tty) return Response.json({ error: "no tty" }, { status: 400 });
      const body = await req.json().catch(() => ({})) as { text?: string };
      if (typeof body.text !== "string" || !body.text) return Response.json({ error: "text required" }, { status: 400 });
      const ttTty = await verifiedTty(sid);
      if (!ttTty) return Response.json({ error: "no tty" }, { status: 400 });
      const res = await sendTextToTui(ttTty, body.text);
      if (res.ok) return Response.json({ ok: true });
      return Response.json({ error: res.error }, { status: 500 });
    }
    // Live mirror TUI содержимого — последние ~50 строк для multi-tab UI
    const mirrorMatch = url.pathname.match(/^\/api\/session\/([^/]+)\/tui-mirror$/);
    if (mirrorMatch) {
      const sid = mirrorMatch[1];
      const meta = sessionMeta.get(sid);
      if (!meta?.tty) return Response.json({ error: "no tty" }, { status: 400 });
      const all = await readAllTerminalContents(new Set([meta.tty]));
      const text = all.get(meta.tty) ?? "";
      const lines = text.split("\n");
      const tail = lines.slice(-50).join("\n");
      return Response.json({ tty: meta.tty, content: tail });
    }
    // Multi-tab: отправить одну raw-клавишу (стрелки, Enter, Esc) в указанный tty
    const rawKeyMatch = url.pathname.match(/^\/api\/session\/([^/]+)\/send-raw-key$/);
    if (rawKeyMatch && req.method === "POST") {
      const sid = rawKeyMatch[1];
      const meta = sessionMeta.get(sid);
      if (!meta?.tty) return Response.json({ error: "no tty" }, { status: 400 });
      const body = await req.json().catch(() => ({})) as { key?: string };
      if (!body.key || typeof body.key !== "string") return Response.json({ error: "key required" }, { status: 400 });
      const rkTty = await verifiedTty(sid);
      if (!rkTty) return Response.json({ error: "no tty" }, { status: 400 });
      const res = await sendRawKey(rkTty, body.key as any);
      tuiContentsCache.byTty.delete(rkTty);
      tuiContentsCache.at = 0;
      if (res.ok) return Response.json({ ok: true });
      return Response.json({ error: res.error }, { status: 500 });
    }

    const answerMatch = url.pathname.match(/^\/api\/session\/([^/]+)\/answer-question$/);
    if (answerMatch && req.method === "POST") {
      const sid = answerMatch[1];
      const meta = sessionMeta.get(sid);
      if (!meta?.tty) return Response.json({ error: "no tty" }, { status: 400 });
      const body = await req.json().catch(() => ({})) as { optionIndex?: number; freeText?: string };
      const idx = Number(body.optionIndex);
      if (!Number.isInteger(idx) || idx < 1 || idx > 20) return Response.json({ error: "invalid optionIndex" }, { status: 400 });
      const freeText = typeof body.freeText === "string" ? body.freeText : undefined;
      const aqTty = await verifiedTty(sid);
      if (!aqTty) return Response.json({ error: "no tty" }, { status: 400 });
      const res = await answerTuiQuestion(aqTty, idx, freeText);
      if (res.ok) return Response.json({ ok: true });
      return Response.json({ error: res.error }, { status: 500 });
    }

    const sendMatch = url.pathname.match(/^\/api\/session\/([^/]+)\/send$/);
    if (sendMatch && req.method === "POST") {
      const sid = sendMatch[1];
      if (switchingSessions.has(sid) || closingSessions.has(sid) || restoringSessions.has(sid)) {
        return Response.json({ error: "Сессия переключается, закрывается или запускается" }, { status: 409 });
      }
      const selfId = await getSelfSessionId();
      if (selfId && sid === selfId) {
        return Response.json({ error: "Это твоя собственная сессия — нельзя слать в неё через дашборд (зацикливание с /remote-control)" }, { status: 400 });
      }
      const meta = sessionMeta.get(sid);
      if (!meta) return Response.json({ error: "session not found" }, { status: 404 });
      // tty из meta может устареть (сессию усыпили/разбудили, вкладку перенесли) — тогда
      // текст уйдёт в ЧУЖУЮ вкладку. Сверяем с живым процессом перед каждой отправкой.
      const liveTty = await verifiedTty(sid);
      if (!liveTty) return Response.json({ terminal: "none", error: "no tty — отправка возможна только для терминальных сессий" }, { status: 400 });
      const body = await req.json().catch(() => ({})) as { text?: string; effort?: string };
      const text = (body.text ?? "").toString();
      const effort = typeof body.effort === "string" ? body.effort : undefined;
      if (!text.trim()) return Response.json({ error: "empty text" }, { status: 400 });
      console.log(`[${new Date().toLocaleTimeString("ru-RU")}] [/send sid=${sid.slice(0, 8)} tty=${liveTty} len=${text.length}] text="${text.slice(0, 80)}"`);
      // Если шлём /rename — сбрасываем кэш заголовка чтобы новое имя подхватилось быстро
      if (text.trim().toLowerCase().startsWith("/rename ")) {
        titleCache.delete(sid);
      }
      // Если шлём /model <alias> — запоминаем оверрайд, чтобы label модели в дашборде
      // обновился сразу (не дожидаясь нового ответа claude). Оверрайд уступит реальному
      // message.model когда придёт следующий assistant-ответ.
      const modelMatch = text.trim().match(/^\/model\s+(\S+)/i);
      if (modelMatch) {
        const alias = modelMatch[1].toLowerCase();
        // Короткие алиасы (opus/sonnet/fable/haiku) резолвим через таблицу — они указывают
        // на «последнюю» модель семейства. Полные claude-* id берём как есть, чтобы новые
        // модели работали без правки таблицы.
        const modelId = MODEL_ALIAS_TO_ID[alias]
          ?? (/^claude-[a-z]+-[\d.-]+$/.test(alias) ? alias : (getSessionAgent(sid) !== "claude" ? modelMatch[1] : undefined));
        if (getSessionAgent(sid) === "codex") {
          const r = await switchCodexModel({
            sid,
            liveTty,
            modelAlias: modelMatch[1],
            effort,
            deps: { controlTerminal },
          });
          if (!r.ok) return Response.json({ terminal: preferredTerm(), error: r.error ?? "switch codex model failed" }, { status: 500 });
          if (modelId) {
            sessionModelOverride.set(sid, { model: modelId, at: Date.now() });
            saveSessionModels();
          }
          return Response.json({ terminal: preferredTerm(), ok: true, verified: r.verified, label: r.label, effort: r.effort, submit: "sent" });
        }
        if (modelId) {
          sessionModelOverride.set(sid, { model: modelId, at: Date.now() });
          saveSessionModels();  // fire-and-forget, переживёт рестарт дашборда
          console.log(`[/model override] sid=${sid} → ${modelId}`);
        }
        if (getSessionAgent(sid) === "kimi") {
          const r = await switchKimiModel({
            sid,
            liveTty,
            modelAlias: modelMatch[1],
            effort,
            deps: {
              controlTerminal,
              sendRawKey,
              readTerminalContents: async (ttys) => {
                tuiContentsCache.at = 0;
                return readAllTerminalContents(ttys);
              },
            },
          });
          if (!r.ok) return Response.json({ terminal: preferredTerm(), error: r.error ?? "switch kimi model failed" }, { status: 500 });
          return Response.json({ terminal: preferredTerm(), ok: true, verified: r.verified, label: r.label, effort: r.effort, submit: "sent" });
        }
        if (modelId) {
          recordAgentEvent(sid, `↻ Модель переключена на ${modelId}`);
        }
      }
      // Если text начинается с `!` — это shell-bang Claude Code (выполнить как bash).
      // Claude Code включает bash-mode только при ЖИВОМ keypress `!`, не при AppleScript paste.
      // Поэтому печатаем через CGEventKeyboardSetUnicodeString (живой набор), потом Enter отдельно.
      if (text.trimStart().startsWith("!")) {
        const typed = await sendTextToTui(liveTty, text);
        if (!typed.ok) return Response.json({ terminal: preferredTerm(), error: typed.error ?? "type-text failed" }, { status: 500 });
        await new Promise(r => setTimeout(r, 120));
        const enter = await sendRawKey(liveTty, "enter");
        if (!enter.ok) return Response.json({ terminal: preferredTerm(), error: enter.error ?? "enter failed" }, { status: 500 });
        return Response.json({ terminal: preferredTerm(), pasteHint: true });
      }
      // Auto-retry на race: если две /send'а в РАЗНЫЕ tabs летят одновременно,
      // AppleScript для одного из них может не успеть удержать активность tab'а — возвращает "race".
      // Один retry с задержкой 300мс обычно достаточен:
      //  - "race" — параллельный /send удерживает активность tab'а, ждём чтобы отпустил
      //  - "none" — AppleScript при 30+ окнах иногда не успевает добежать до нужного tty
      //    и возвращает 'none' хотя tab физически жив. Повтор через 300мс обычно проходит.
      const outgoing = prepareKimiChatInput(sid, text);
      let { result, stderr } = await controlTerminal(liveTty, "send", outgoing);
      if (result === "race" || result === "none") {
        await new Promise(r => setTimeout(r, 300));
        ({ result, stderr } = await controlTerminal(liveTty, "send", outgoing));
      }
      if (result === "race") {
        return Response.json({ terminal: "race", error: `Не удалось удержать активность вкладки ttyS${liveTty.replace(/^.*ttys/, "")} — два сообщения в разные чаты одновременно. Повтори отправку через секунду.` }, { status: 500 });
      }
      if (result === "none") {
        return Response.json({ terminal: "none", error: `tty ${liveTty} не найден ни в Terminal, ни в iTerm2 — окно закрыто? Или у тебя >30 окон терминала, закрой лишние.` }, { status: 500 });
      }
      if (stderr) {
        return Response.json({ terminal: result, error: stderr }, { status: 500 });
      }
      // Длинное/multi-line сообщение: Claude TUI 2.x после paste остаётся в edit-mode,
      // trailing newline от `do script` идёт как ещё одна пустая строка, а не submit.
      // Гарантируем submit физическим Enter через CGEvent.
      // Раньше дожим Enter делался по эвристике «длинное или multi-line», причём в
      // устаревший meta.tty. Эвристика мимо: отправка срывалась и на коротких, когда
      // поверх промпта висел оверлей TUI. Теперь вместо угадывания проверяем факт —
      // опустела ли строка ввода, и дожимаем, пока не опустеет.
      const submitState = await ensureSubmitted(liveTty, outgoing);
      return Response.json({ terminal: result, pasteHint: true, submit: submitState });
    }

    return new Response("Not found", { status: 404 });
  },
});

console.log(`Dashboard: http://localhost:${PORT}`);

// Отправка сообщения в main-сессию (CC Dash) — рапорт о ходе миграции.
// Использует APPLESCRIPT_BODY (двойной, работает и с Terminal.app, и с iTerm2).
// Игнорирует ошибки — рапорт best-effort, миграция должна продолжаться даже если
// CC Dash недоступна.
async function notifyMainSession(msg: string): Promise<void> {
  if (!mainSessionSid) return;
  const meta = sessionMeta.get(mainSessionSid);
  if (!meta?.tty) return;
  try { await controlTerminal(meta.tty, "send", msg); } catch {}
  // Дать TUI 200мс переварить перед следующим сообщением
  await new Promise(r => setTimeout(r, 200));
}

// Автомиграция non-main сессий из Terminal.app в iTerm2 при первом старте после
// переключения preferredTerm=iTerm2. Запускается ОДИН раз (флаг ~/.cc-dashboard/
// migrated-to-iterm2.flag), только если: (a) preferredTerm=iTerm2, (b) iTerm2
// запущен, (c) в Terminal.app остались живые sessions. Каждую (кроме main):
// SIGTERM claude → close Terminal-tab → restoreSession в iTerm2 → wait 8с.
// Main-сессия НЕ трогается — её пусть юзер сам через кнопку «Реанимировать
// CC Dash» в меню (сама себя убить и restart-ить она не может, это же
// работающий AI-агент, который запросил миграцию).
// Каждый шаг рапортует в CC Dash через notifyMainSession — юзер видит процесс
// как разговор с ассистентом, а не молчаливый background.
async function autoMigrateToIterm2() {
  if (preferredTerm() !== "iTerm2") return;
  const flagPath = join(homedir(), ".cc-dashboard", "migrated-to-iterm2.flag");
  if (existsSync(flagPath)) return;  // уже мигрировали
  // Ждём чтобы snapshot() успел заполнить sessionMeta (обычно через 3-5с после старта)
  await new Promise(r => setTimeout(r, 8000));
  // Собираем список tty в Terminal.app
  const termTabsScript = `set out to ""
try
  tell application "Terminal"
    if it is running then
      repeat with w in windows
        try
          repeat with t in tabs of w
            try
              set out to out & (tty of t) & linefeed
            end try
          end repeat
        end try
      end repeat
    end if
  end tell
end try
return out`;
  const proc = Bun.spawnSync(["osascript", "-e", termTabsScript]);
  const termTtys = new Set(
    proc.stdout.toString().split("\n").map(s => s.trim().replace(/^\/dev\//, "")).filter(Boolean)
  );
  if (termTtys.size === 0) {
    console.log("[auto-migrate] Terminal.app пуст — нечего мигрировать, ставлю флаг и выхожу");
    try { await Bun.write(flagPath, String(Date.now())); } catch {}
    return;
  }
  await notifyMainSession(
    "🔄 [АВТОМИГРАЦИЯ v1.0.77] Получил обновление дашборда — перехожу с Terminal.app на iTerm2. " +
    "Сейчас по одной закрою наши сессии в Terminal.app и открою заново в iTerm2. " +
    "Твоя сессия (CC Dash) останется последней — сама себя закрыть не могу, потом попрошу тебя сделать это вручную. " +
    "Расскажу когда дойду до этого момента. Начинаю."
  );
  // Найти все sid+cwd+pid для этих tty (кроме mainSessionSid)
  const targets: { sid: string; tty: string; cwd: string; pid: number; title?: string }[] = [];
  for (const [sid, meta] of sessionMeta) {
    if (!meta.tty || !meta.cwd || !meta.pid || meta.pid <= 0) continue;
    if (!termTtys.has(meta.tty)) continue;
    if (sid === mainSessionSid) continue;  // main — пусть юзер сам
    targets.push({ sid, tty: meta.tty, cwd: meta.cwd, pid: meta.pid, title: meta.title });
  }
  if (targets.length === 0) {
    console.log("[auto-migrate] нет non-main сессий в Terminal.app для миграции");
    await notifyMainSession(
      "Нашёл только твою сессию в Terminal.app — non-main сессий для миграции нет. " +
      "Закрой мой Terminal-таб (Cmd+W → Terminate) и жми в меню дашборда «Настройки → Реанимировать CC Dash» — оживу в iTerm2."
    );
    try { await Bun.write(flagPath, String(Date.now())); } catch {}
    return;
  }
  console.log(`[auto-migrate] нашёл ${targets.length} non-main сессий в Terminal.app, начинаю миграцию`);
  await notifyMainSession(`Всего сессий к переносу: ${targets.length}. Начинаю по одной. При ошибке — сессия остаётся живой в Terminal.app (не убиваю, пока новая вкладка в iTerm не создалась).`);
  let done = 0, migrated = 0, skipped = 0;
  for (const t of targets) {
    done++;
    const label = t.title || t.cwd || t.sid.slice(0,8);
    console.log(`[auto-migrate] → ${label} (sid=${t.sid.slice(0,8)}, tty=${t.tty}, pid=${t.pid})`);
    // ТРАНЗАКЦИОННОСТЬ: сначала пробуем создать таб в iTerm2 через AppleScript
    // (без closeSession в Terminal.app). Если получилось — убиваем старую claude
    // и закрываем Terminal-tab. Если нет — оставляем сессию живой, идём дальше.
    // Иначе fail restoreSession = потерянная сессия (баг из репорта Кристины 2026-06-15).
    const cwdEscaped = shellEscape(t.cwd);
    const probeScript = restoreScript();  // возвращает iTerm-версию когда preferredTerm=iTerm2
    // Пробуем открыть таб в iTerm ДО убийства claude в Terminal.
    // Но restoreSession делает fresh --resume — если старый claude ещё жив, он держит
    // блокировку jsonl (Claude Code allows single-writer). Нужно сначала SIGTERM.
    // Компромисс: SIGTERM → короткий wait → restoreSession → если fail, restore claude
    // руками через AppleScript в Terminal.app обратно.
    await notifyMainSession(`[${done}/${targets.length}] Переношу «${label}»…`);
    try { process.kill(t.pid, "SIGTERM"); } catch {}
    await new Promise(r => setTimeout(r, 800));
    try { process.kill(t.pid, 0); try { process.kill(t.pid, "SIGKILL"); } catch {} } catch {}
    // Попытка №1: restoreSession в iTerm
    const r = await restoreSession(t.sid, t.cwd, t.title, true);
    if (!r.ok) {
      console.error(`[auto-migrate] restoreSession failed for ${t.sid.slice(0,8)}: ${r.error}`);
      skipped++;
      // Восстанавливаем в Terminal.app — новая claude-вкладка вместо только что убитой.
      // Тот же sid, тот же cwd — jsonl продолжится где закончилась.
      const fallbackScript = `tell application "Terminal"
  activate
  do script "cd ${cwdEscaped} && claude --resume ${t.sid} --permission-mode auto"
end tell`;
      Bun.spawnSync(["osascript", "-e", fallbackScript]);
      await notifyMainSession(`[${done}/${targets.length}] ⚠ Не смог открыть «${label}» в iTerm: ${r.error}. Откатил обратно в Terminal.app — сессия жива, переезжай её вручную позже через Resume.`);
      await new Promise(r => setTimeout(r, 5000));
      continue;
    }
    // Только сейчас закрываем Terminal-tab — новая вкладка в iTerm уже открыта.
    const closeScript = `tell application "Terminal"
  repeat with w in windows
    try
      repeat with t in tabs of w
        try
          if (tty of t) is "/dev/${t.tty}" then
            do script "exit" in t
            delay 0.3
            close t saving no
            return "ok"
          end if
        end try
      end repeat
    end try
  end repeat
end tell`;
    Bun.spawnSync(["osascript", "-e", closeScript]);
    migrated++;
    await notifyMainSession(`[${done}/${targets.length}] ✓ «${label}» в iTerm. Жду 10с чтобы claude поднялся.`);
    await new Promise(r => setTimeout(r, 10000));
  }
  console.log(`[auto-migrate] итог: мигрировано ${migrated}, пропущено ${skipped}, всего ${done}`);
  console.log(`[auto-migrate] завершено; main-сессия остаётся в Terminal.app до ручной кнопки «Реанимировать CC Dash»`);
  const summary = skipped === 0
    ? `✅ Миграция non-main сессий завершена (${migrated} шт).`
    : `⚠ Миграция non-main завершена: ${migrated} успешно, ${skipped} откатилось обратно в Terminal.app (не сумел открыть в iTerm). Пропущенные — переезжай позже вручную через Resume-кнопку карточки.`;
  await notifyMainSession(
    summary + "\n\n" +
    "Теперь последний шаг — я сама. Сама себя закрыть/перезапустить не могу, это делаешь ты:\n" +
    "1) Найди в Terminal.app мой таб (называется «CC Dash»)\n" +
    "2) Закрой его: Cmd+W → в диалоге «процесс запущен» жми Terminate\n" +
    "3) В дашборде открой ☰ Menu → Настройки → нажми «Реанимировать CC Dash»\n" +
    "4) Через ~8 сек я снова буду с тобой, но уже в iTerm. При первой команде macOS может спросить разрешение iTerm на управление приложениями — жми Allow."
  );
  try { await Bun.write(flagPath, String(Date.now())); } catch {}
}
setTimeout(() => { autoMigrateToIterm2().catch(e => console.error("[auto-migrate] fatal:", e)); }, 12000);

// Post-restart hook: если update-apply оставил флаг pending-setup.flag, запустить
// setup-local.ts в фоне (5 сек задержка чтобы сервер точно поднялся). Это нужно
// чтобы новые обязательные компоненты (iTerm2, whisper-cpp, ffmpeg) установились
// у клиентов после auto-update — сам update-apply копирует файлы, но не выполняет
// setup-local, потому что оно должно происходить после restart.
setTimeout(async () => {
  const flagPath = join(homedir(), ".cc-dashboard", "pending-setup.flag");
  if (!existsSync(flagPath)) return;
  console.log("[post-restart] pending-setup.flag найден → запускаю setup-local.ts в фоне");
  try { unlinkSync(flagPath); } catch {}
  // ВАЖНО: setup-local.ts надо запускать из SRC-репо (клон), НЕ из RUNTIME.
  // SRC определяется через import.meta.dir внутри скрипта → если запустить из
  // RUNTIME, SRC===RUNTIME и `cpSync(server.ts из SRC в RUNTIME)` копирует
  // файл сам в себя → ENOENT. Путь к репо лежит в ~/.cc-dashboard/repo-path.txt.
  let setupPath = "";
  try {
    const repoPath = (await Bun.file(join(homedir(), ".cc-dashboard", "repo-path.txt")).text()).trim();
    const candidate = join(repoPath, "setup-local.ts");
    if (existsSync(candidate)) setupPath = candidate;
  } catch {}
  if (!setupPath) {
    console.error("[post-restart] setup-local.ts в репо не найден (repo-path.txt пуст?)");
    await notifyMainSession("⚠ setup-local.ts в репо не найден — pending-setup пропущен. Юзер должен запустить вручную: `bun run <путь-к-репо>/setup-local.ts`");
    return;
  }
  console.log(`[post-restart] запускаю ${setupPath}`);
  // Не спамить рапортами при повторных апдейтах, когда всё давно установлено.
  // Считаем "первый апдейт" = нет флага migrated-to-iterm2.flag ИЛИ iTerm ещё
  // не установлен. Иначе — короткое тихое сообщение (или ничего).
  const migrateFlag = existsSync(join(homedir(), ".cc-dashboard", "migrated-to-iterm2.flag"));
  const itermInstalled = existsSync("/Applications/iTerm.app")
    || existsSync(join(homedir(), "Applications", "iTerm.app"));
  const isFirstMajorUpdate = !migrateFlag || !itermInstalled;
  if (isFirstMajorUpdate) {
    await notifyMainSession(
      "🔧 [ОБНОВЛЕНИЕ] Получил новый апдейт дашборда. Сейчас запущу setup-local.ts — он поставит iTerm через brew (3-5 мин) и включит его как основной терминал. Дождусь и потом перевезу все сессии из Terminal.app в iTerm. Продолжай работать, я буду рапортовать."
    );
  }
  const bunBin = Bun.which("bun") || "/opt/homebrew/bin/bun";
  const proc = Bun.spawn([bunBin, "run", setupPath], {
    cwd: dirname(setupPath),
    stdout: "inherit", stderr: "inherit",
    env: { ...process.env, CC_DASH_POST_RESTART: "1" },
  });
  proc.exited.then(async code => {
    console.log(`[post-restart] setup-local.ts finished code=${code}`);
    if (!isFirstMajorUpdate) return;  // не спамить рутинный успех
    if (code === 0) await notifyMainSession("✓ setup-local.ts отработал. Через несколько секунд запущу автомиграцию сессий.");
    else await notifyMainSession(`⚠ setup-local.ts вернул код ${code}. Смотри логи ~/.cc-dashboard/err.log. Автомиграция всё равно попробует запуститься.`);
  });
}, 5000);
