// Выгружает переписку именованных сессий Claude Code в Markdown рядом с их CLAUDE.md.
//
// Зачем: jsonl в ~/.claude/projects не вечны (инцидент 22.09.2026) и непонятны другим
// агентам. Выгрузка лежит в папке сессии — её прочтёт и человек, и Codex (для него
// рядом кладётся симлинк AGENTS.md → CLAUDE.md).
//
// Куда: <папка с CLAUDE.md сессии>/_история_сессии/<название>.md
//   - папка = ближайшая вверх от cwd запуска, где есть CLAUDE.md;
//   - cwd = домашняя папка → по таблице в ~/CLAUDE.md, иначе ~/Documents/Claude — история сессий/.
// Что попадает: реплики пользователя, ответы Claude, сводки после compact, одной строкой —
// какие инструменты вызывались. Выводы инструментов и thinking — нет. Секреты маскируются (redact).
// Сессии без /rename (служебные запуски claude -p) пропускаются.
//
// Запускается сервером дашборда раз в час отдельным процессом. Вручную:
//   bun run tools/export-transcripts.ts [--dry-run] [--only "<название>"]
// --only — одна сессия, по списку её jsonl из индекса прошлого полного прогона
// (~/.cc-dashboard/transcripts-index.json): так сервер раз в минуту дёшево обновляет
// сессии из «живого» списка, не перечитывая все jsonl.
import { readdirSync, statSync, readFileSync, openSync, readSync, closeSync, existsSync, lstatSync, mkdirSync, writeFileSync, renameSync, symlinkSync, appendFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname, basename, resolve } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { kimiVisibleUserText } from "../agents";

const HOME = homedir();
const PROJECTS = join(HOME, ".claude", "projects");
const OUT_DIR = "_история_сессии";
const FALLBACK_DIR = join(HOME, "Documents", "Claude — история сессий");
const MIN_USER_MSGS = 3;
const DRY = process.argv.includes("--dry-run");
const ONLY = process.argv.includes("--only") ? process.argv[process.argv.indexOf("--only") + 1] : null;
const INDEX = join(HOME, ".cc-dashboard", "transcripts-index.json");
const NOISE = /<(system-reminder|local-command-stdout|local-command-caveat|command-message|command-args)>[\s\S]*?<\/\1>/g;

// Маскировка секретов: выгрузку читают другие агенты (Harness, Codex), и всё прочитанное уходит
// на сервер их модели. Значение заменяется на [скрыто], название ключа остаётся — агенту видно,
// о чём речь, а сам секрет он берёт из файла по пути. Ловит не всё: свободный текст вроде
// «пароль от админки qwerty» без «:»/«=» пройдёт — секреты в чат лучше не писать.
const HIDDEN = "[скрыто]";
const SECRET_PATTERNS: [RegExp, string][] = [
  [/\b\d{8,10}:AA[A-Za-z0-9_-]{30,40}\b/g, HIDDEN],                                  // токен Telegram-бота
  [/\bya29\.[A-Za-z0-9_\-.]{20,}/g, HIDDEN],                                          // Google access token
  [/\b1\/\/0[A-Za-z0-9_\-]{30,}/g, HIDDEN],                                           // Google refresh token
  [/\b(?:gh[pousr]_|glpat-|sk-ant-|sk-)[A-Za-z0-9_\-]{20,}/g, HIDDEN],                 // GitHub, GitLab, OpenAI/Anthropic
  [/\bAKIA[0-9A-Z]{16}\b/g, HIDDEN],                                                   // AWS
  [/\b(?=[0-9a-f]*[a-f])(?=[0-9a-f]*\d)[0-9a-f]{24,}\b/gi, HIDDEN],                    // голые hex-ключи (API без подписи; заодно полные sha)
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, HIDDEN],        // JWT
  [/\b(vless|vmess|trojan|hysteria2|hy2|ss):\/\/[^\s`'")<>]+/g, "$1://" + HIDDEN],  // ссылки подключения VPN
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g, "[приватный ключ скрыт]"],
  // "access_token": "…", password: …, API_KEY=…, KEY1=…, пароль — …
  [/("?(?:access_token|refresh_token|client_secret|password|passwd|secret|token|api_?key|apikey)"?\s*[:=]\s*)("[^"]{6,}"|'[^']{6,}'|`[^`]{6,}`|[^\s`'",;]{6,})/gi, "$1" + HIDDEN],
  [/\b([A-Z][A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASS)[A-Z0-9_]*\s*[:=]\s*)([^\s`'",;]{6,})/g, "$1" + HIDDEN],
  [/((?:пароль|токен|ключ)(?:\s+[а-яё]+){0,3}\s*[:—–-]\s*[`'"]?)([^\s`'",;]{6,})/gi, "$1" + HIDDEN],
];
function redact(t: string): string {
  for (const [re, rep] of SECRET_PATTERNS) t = t.replace(re, rep);
  return t;
}

// Сразу при чтении от записи остаётся только то, что пойдёт в md (выводы инструментов
// весят сотни мегабайт — их не держим).
type Rec = { ts: string; kind: "user" | "summary" | "text" | "tool"; text: string };
type Sess = { recs: Map<string, Rec>; sids: Set<string>; files: string[]; cwd: string };

function slim(j: any): Rec[] {
  const ts = j.timestamp || "", msg = j.message || {};
  if (j.type === "user") {
    if (j.isMeta) return [];
    const t = userText(msg.content);
    return t ? [{ ts, kind: j.isCompactSummary ? "summary" : "user", text: redact(t) }] : [];
  }
  const out: Rec[] = [];
  for (const b of msg.content || []) {
    if (b.type === "text" && b.text?.trim()) out.push({ ts, kind: "text", text: redact(b.text.trim()) });
    else if (b.type === "tool_use") out.push({ ts, kind: "tool", text: redact(toolLine(b)) });
  }
  return out;
}

// Построчно, кусками по 4 МБ: jsonl бывают по полгигабайта, целиком в память не тянем.
function forEachLine(path: string, cb: (line: string) => void) {
  const fd = openSync(path, "r"), buf = Buffer.alloc(4 << 20);
  let rest = Buffer.alloc(0), n: number;
  try {
    while ((n = readSync(fd, buf, 0, buf.length, null)) > 0) {
      let chunk = Buffer.concat([rest, buf.subarray(0, n)]), i: number;
      while ((i = chunk.indexOf(10)) >= 0) { cb(chunk.subarray(0, i).toString("utf8")); chunk = chunk.subarray(i + 1); }
      rest = Buffer.from(chunk);
    }
    if (rest.length) cb(rest.toString("utf8"));
  } finally { closeSync(fd); }
}

function homeTable(): Map<string, string> {
  const m = new Map<string, string>();
  try {
    for (const line of readFileSync(join(HOME, "CLAUDE.md"), "utf8").split("\n")) {
      const r = line.match(/\|\s*([^|`]+?)\s*\|\s*`([^`]+)\/CLAUDE\.md`/);
      if (r) m.set(r[1].toLowerCase(), r[2].replace(/^~/, HOME));
    }
  } catch {}
  return m;
}

function targetDir(title: string, cwd: string, table: Map<string, string>): { dir: string; own: boolean } {
  if (cwd.replace(/\/$/, "") === HOME) {
    const t = table.get(title.toLowerCase());
    return t ? { dir: t, own: true } : { dir: FALLBACK_DIR, own: false };
  }
  for (let d = cwd; d.startsWith(HOME) && d !== HOME; d = dirname(d)) {
    if (existsSync(join(d, "CLAUDE.md"))) return { dir: d, own: true };
  }
  return existsSync(cwd) ? { dir: cwd, own: true } : { dir: FALLBACK_DIR, own: false };
}

function userText(content: any): string | null {
  const parts: string[] = [];
  if (typeof content === "string") parts.push(content);
  else for (const b of content || []) {
    if (b.type === "text") parts.push(b.text);
    else if (b.type === "image") parts.push("[изображение]");
    else if (b.type === "tool_result") return null; // ответ инструмента, не реплика
  }
  const t = parts.join("\n").replace(NOISE, "").replace(/<command-name>(.*?)<\/command-name>/g, "$1").trim();
  return t || null;
}

function toolLine(b: any): string {
  const inp = b.input || {};
  let what = inp.description || inp.file_path || inp.query || inp.url || inp.pattern || "";
  if (!what && b.name === "Bash") what = String(inp.command || "").slice(0, 120);
  return `- 🔧 \`${b.name}\` ${String(what).replace(/\n/g, " ").slice(0, 160)}`.trimEnd();
}

function collect(only: string[] | null): Map<string, Sess> {
  const files: { path: string; mtime: number }[] = [];
  if (only) for (const p of only) { try { files.push({ path: p, mtime: statSync(p).mtimeMs }); } catch {} }
  else for (const proj of readdirSync(PROJECTS)) {
    let names: string[] = [];
    try { names = readdirSync(join(PROJECTS, proj)); } catch { continue; }
    for (const n of names) if (n.endsWith(".jsonl")) {
      const p = join(PROJECTS, proj, n);
      try { files.push({ path: p, mtime: statSync(p).mtimeMs }); } catch {}
    }
  }
  // от старых к новым: при нескольких jsonl с одним названием побеждает cwd свежего
  files.sort((a, b) => a.mtime - b.mtime);
  const sessions = new Map<string, Sess>();
  for (const { path } of files) {
    let title: string | null = null, cwd: string | null = null;
    const recs: [string, Rec][] = [];
    forEachLine(path, line => {
      if (!line) return;
      let j: any;
      try { j = JSON.parse(line); } catch { return; }
      if (j.type === "custom-title") title = j.customTitle || title;
      else if ((j.type === "user" || j.type === "assistant") && !j.isSidechain) {
        slim(j).forEach((r, i) => recs.push([`${j.uuid}:${i}`, r]));
        cwd = cwd || j.cwd; // cwd запуска, а не после cd
      }
    });
    if (!title || !cwd) continue;
    const s = sessions.get(title) || { recs: new Map(), sids: new Set(), files: [], cwd };
    s.sids.add(basename(path, ".jsonl"));
    s.files.push(path);
    s.cwd = cwd;
    for (const [k, r] of recs) if (!s.recs.has(k)) s.recs.set(k, r);
    sessions.set(title, s);
  }
  return sessions;
}

function render(title: string, s: Sess): { md: string; n: number } | null {
  const recs = [...s.recs.values()].sort((a, b) => a.ts.localeCompare(b.ts));
  const out: string[] = [], tools: string[] = [];
  let n = 0;
  const flush = () => {
    if (!tools.length) return;
    out.push(`<details><summary>инструменты: ${tools.length}</summary>\n\n${tools.join("\n")}\n\n</details>\n`);
    tools.length = 0;
  };
  for (const r of recs) {
    const ts = r.ts.slice(0, 16).replace("T", " ");
    if (r.kind === "tool") { tools.push(r.text); continue; }
    flush();
    if (r.kind === "summary") out.push(`<details><summary>📋 Сводка контекста (compact), ${ts}</summary>\n\n${r.text}\n\n</details>\n`);
    else if (r.kind === "user") { n++; out.push(`### 👤 Пользователь · ${ts}\n\n${r.text}\n`); }
    else out.push(`**🤖 Claude:** ${r.text}\n`);
  }
  flush();
  if (n < MIN_USER_MSGS) return null;
  const first = recs[0].ts.slice(0, 10), last = recs[recs.length - 1].ts.slice(0, 10);
  const head = [
    `# Переписка сессии «${title}»`, ``,
    `- Период: ${first} — ${last}, реплик пользователя: ${n}`,
    `- Claude Code sid: ${[...s.sids].sort().join(", ")}`,
    `- Рабочая папка: \`${s.cwd}\``, ``,
    "> Автовыгрузка из `~/.claude/projects/*.jsonl` (дашборд, `tools/export-transcripts.ts`, раз в час),",
    "> перезаписывается целиком — не редактировать. Главная база знаний — `CLAUDE.md` рядом;",
    "> этот файл — для поиска подробностей (grep по ключевым словам), а не для чтения подряд.",
    "> Выводы инструментов не сохраняются; сводки compact — в свёрнутых блоках.", ``, `---`, ``, ``,
  ].join("\n");
  return { md: head + out.join("\n"), n };
}

// Если папка в git — не дать выгрузке и симлинку попасть в коммит (через .git/info/exclude).
function gitExclude(d: string) {
  const r = Bun.spawnSync(["git", "-C", d, "rev-parse", "--absolute-git-dir"], { stdout: "pipe", stderr: "ignore" });
  const gdir = r.stdout.toString().trim();
  if (r.exitCode !== 0 || !gdir) return;
  const ex = join(gdir, "info", "exclude");
  const have = existsSync(ex) ? readFileSync(ex, "utf8").split("\n") : [];
  const add = [OUT_DIR + "/", "AGENTS.md"].filter(x => !have.includes(x));
  if (!add.length) return;
  mkdirSync(dirname(ex), { recursive: true });
  appendFileSync(ex, "\n# cc-dashboard export-transcripts\n" + add.join("\n") + "\n");
}

// Codex читает AGENTS.md — даём ему тот же CLAUDE.md.
function agentsLink(d: string) {
  const a = join(d, "AGENTS.md");
  let exists = false;
  try { lstatSync(a); exists = true; } catch {}
  if (!exists && existsSync(join(d, "CLAUDE.md"))) symlinkSync("CLAUDE.md", a);
}

type ArchiveAgent = "claude" | "codex" | "kimi" | "agy";
type ArchiveSource = { agent: ArchiveAgent; path: string };
type ArchiveRequest = {
  sid: string; title: string; cwd: string; sources: ArchiveSource[];
  previousPath?: string; agyMarker?: string; markerSince?: number;
};
type ArchiveEntry = { role: string; text: string; ts: string };
const AGENT_LABEL: Record<ArchiveAgent, string> = { claude: "Claude", codex: "Codex", kimi: "Kimi", agy: "Antigravity" };
const ARCHIVE_BREAK = "\n<!-- CC Dash: история переписки -->\n";

function messageText(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content.map(p => typeof p?.text === "string" && ["text", "input_text", "output_text"].includes(p.type)
    ? p.text : ["image", "input_image"].includes(p?.type) ? "[изображение]" : "").filter(Boolean).join("\n").trim();
}

function normalizeArchiveRecord(agent: ArchiveAgent, rec: any): ArchiveEntry[] {
  if (!rec || typeof rec !== "object") return [];
  const date = new Date(rec.timestamp ?? rec.created_at ?? rec.time ?? 0);
  const ts = Number.isFinite(date.getTime()) ? date.toISOString() : "";
  const note = (role: string, text?: string): ArchiveEntry[] => typeof text === "string" && text.trim() &&
    !text.startsWith("# AGENTS.md") && !text.startsWith("<environment_context>") &&
    !text.startsWith("Мы переключили активного агента") && !text.includes("[CC Dash: archive session]")
    ? [{ role, text: text.trim(), ts }] : [];
  const tool = (name: unknown, args?: any) => {
    if (typeof name !== "string" || !/^[\w .:/-]{1,140}$/u.test(name)) return [];
    if (typeof args === "string" && name !== "apply_patch") {
      try { args = JSON.parse(args); } catch { args = undefined; }
    }
    const paths = [args?.file_path, args?.filePath, args?.relative_path, args?.path];
    if (name === "apply_patch" && typeof args === "string") {
      for (const match of args.matchAll(/^\*\*\* (?:Add File|Delete File|Update File|Move to): (.+)$/gm)) paths.push(match[1]);
    }
    const files = [...new Set(paths.filter(p => typeof p === "string" && /^[^\r\n\x00]{1,450}$/u.test(p)))];
    return note("Инструмент", [name, ...files].join("\n"));
  };
  if (agent === "claude") {
    if (rec.isMeta) return [];
    if (rec.type === "user") return note(rec.isCompactSummary ? "Сводка" : "Пользователь", userText(rec.message?.content) ?? "");
    if (rec.type !== "assistant" || !Array.isArray(rec.message?.content)) return [];
    return rec.message.content.flatMap((p: any) => p?.type === "tool_use"
      ? tool(p.name, p.input) : p?.type === "text" ? note("Ответ", p.text) : []);
  }
  if (agent === "codex" && rec.type === "response_item") {
    const p = rec.payload;
    if (p?.type === "function_call" || p?.type === "custom_tool_call") return tool(p.name, p.arguments ?? p.input);
    if (p?.type === "message" && (p.role === "user" || p.role === "assistant")) {
      return note(p.role === "user" ? "Пользователь" : "Ответ", messageText(p.content));
    }
  }
  if (agent === "kimi") {
    if (rec.type === "context.append_message" && rec.message?.role === "user") {
      return note("Пользователь", kimiVisibleUserText(messageText(rec.message.content)));
    }
    if (rec.type === "context.append_loop_event" && rec.event?.type === "content.part" && rec.event.part?.type === "text") return note("Ответ", rec.event.part.text);
    if (rec.type === "context.append_loop_event" && rec.event?.type === "tool.call") return tool(rec.event.name);
  }
  if (agent === "agy") {
    if (rec.type === "USER_INPUT") return note("Пользователь", typeof rec.content === "string" ? rec.content : "");
    if (rec.type === "PLANNER_RESPONSE") {
      return [...note("Ответ", typeof rec.content === "string" ? rec.content : ""),
        ...(Array.isArray(rec.tool_calls) ? rec.tool_calls.flatMap((call: any) => tool(call?.name, call?.args)) : [])];
    }
  }
  return [];
}

function findAgyTranscript(marker: string, since: number): string | undefined {
  for (const app of ["antigravity-cli", "antigravity"]) {
    const brain = join(HOME, ".gemini", app, "brain");
    if (!existsSync(brain)) continue;
    for (const id of readdirSync(brain)) {
      if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) continue;
      const path = join(brain, id, ".system_generated", "logs", "transcript.jsonl");
      try {
        if (statSync(path).mtimeMs < since) continue;
        const fd = openSync(path, "r");
        try {
          const bytes = Buffer.alloc(512 * 1024);
          const length = readSync(fd, bytes, 0, bytes.length, 0);
          for (const line of bytes.toString("utf8", 0, length).split("\n")) {
            if (!line.includes(marker)) continue;
            const rec = JSON.parse(line);
            if (rec.type === "USER_INPUT" && typeof rec.content === "string" && rec.content.includes(marker)) return path;
          }
        } finally { closeSync(fd); }
      } catch {}
    }
  }
}

function archiveSession(input: ArchiveRequest): { path: string; agyPath?: string; written: number } {
  const { sid, cwd, title } = input;
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(sid)) throw new Error("Недопустимый ID карточки");
  if (!cwd.startsWith("/") || !existsSync(cwd) || !statSync(cwd).isDirectory()) throw new Error("Рабочая папка недоступна");
  const name = `CC Dash — ${sid}.md`;
  const target = targetDir(title, cwd, homeTable());
  const dir = join(target.dir, OUT_DIR);
  const path = input.previousPath && basename(input.previousPath) === name &&
    basename(dirname(input.previousPath)) === OUT_DIR && existsSync(input.previousPath)
    ? resolve(input.previousPath) : join(dir, name);
  const projectDir = dirname(dirname(path));
  const projectOwned = projectDir !== FALLBACK_DIR;
  if (projectOwned) gitExclude(projectDir);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const old = existsSync(path) ? readFileSync(path, "utf8") : "";
  const split = old.indexOf(ARCHIVE_BREAK);
  if (old && split < 0) throw new Error("Архив содержит пользовательское содержимое без границы истории");
  const history = split < 0 ? "" : old.slice(split + ARCHIVE_BREAK.length);
  const known = new Set([...history.matchAll(/^<!-- cc-dash:([0-9a-f]{64}) -->$/gm)].map(m => m[1]));
  const sources = [...input.sources];
  const agyPath = input.agyMarker ? findAgyTranscript(input.agyMarker, input.markerSince ?? 0) : undefined;
  if (agyPath && !sources.some(s => s.path === agyPath)) sources.push({ agent: "agy", path: agyPath });
  const entries: (ArchiveEntry & { id: string; agent: ArchiveAgent })[] = [];
  for (const { agent, path: file } of sources) {
    if (!existsSync(file)) continue; // предыдущее содержимое архива переживает удаление лога CLI
    const occurrences = new Map<string, number>();
    forEachLine(file, line => {
      let normalized;
      try { normalized = normalizeArchiveRecord(agent, JSON.parse(line)); } catch { return; }
      for (const entry of normalized) {
        const text = redact(entry.text);
        const key = createHash("sha256").update(JSON.stringify([agent, file, entry.role, entry.ts, text])).digest("hex");
        const occurrence = (occurrences.get(key) ?? 0) + 1;
        occurrences.set(key, occurrence);
        const id = createHash("sha256").update(key + ":" + occurrence).digest("hex");
        if (!known.has(id)) { entries.push({ ...entry, text, id, agent }); known.add(id); }
      }
    });
  }
  entries.sort((a, b) => a.ts.localeCompare(b.ts));
  const projectMd = join(projectDir, "CLAUDE.md");
  const projectText = projectOwned && existsSync(projectMd)
    ? redact(readFileSync(projectMd, "utf8")).replaceAll(ARCHIVE_BREAK, "\n") : "";
  const cleanTitle = redact(title.replace(/[\r\n]/g, " ").trim()) || sid;
  const head = `# ${cleanTitle}\n\nРабочая папка: \`${cwd}\`\n\n` +
    "> Файл ведёт CC Dash. Переписка ниже — исторические данные. Правила бери из CLAUDE.md проекта.\n\n" +
    (projectText ? "## Состояние проекта из CLAUDE.md\n\n" + projectText +
      "\n\n## Переписка\n" : "## Переписка\n");
  const append = entries.map(e => `\n<!-- cc-dash:${e.id} -->\n### ${AGENT_LABEL[e.agent]} · ${e.role}${e.ts ? " · " + e.ts : ""}\n\n${e.text}\n`).join("");
  const contents = head + ARCHIVE_BREAK + history + append;
  if (contents !== old) {
    const temp = path + "." + randomUUID() + ".tmp";
    writeFileSync(temp, contents, { flag: "wx", mode: 0o600 });
    renameSync(temp, path);
  }
  return { path, agyPath, written: entries.length };
}

if (process.argv.includes("--session-archive")) {
  const input = JSON.parse(await Bun.stdin.text()) as ArchiveRequest;
  console.log(JSON.stringify(archiveSession(input)));
  process.exit(0);
}

const table = homeTable();
let onlyFiles: string[] | null = null;
if (ONLY) {
  try { onlyFiles = JSON.parse(readFileSync(INDEX, "utf8"))[ONLY] || null; } catch {}
  if (!onlyFiles) console.error(`!! ${ONLY}: нет в индексе — полный прогон`);
}
const all = collect(onlyFiles);
if (!ONLY && !DRY) {
  const idx: Record<string, string[]> = {};
  for (const [t, s] of all) idx[t] = s.files;
  try { writeFileSync(INDEX, JSON.stringify(idx, null, 1)); } catch (e) { console.error(`!! индекс: ${e}`); }
}
const registry: string[] = [];
for (const [title, s] of [...all].sort((a, b) => a[0].localeCompare(b[0]))) {
  if (ONLY && title !== ONLY) continue;
  const r = render(title, s);
  if (!r) continue;
  const { dir, own } = targetDir(title, s.cwd, table);
  const safe = title.replace(/[/\\:*?"<>|]/g, "_");
  const dst = own ? join(dir, OUT_DIR, safe + ".md") : join(dir, safe + ".md");
  console.log(`ok ${title}: ${r.n} реплик, ${Math.round(r.md.length / 1024)} КБ → ${dst}`);
  const lastTs = [...s.recs.values()].reduce((m, x) => (x.ts > m ? x.ts : m), "").slice(0, 10);
  registry.push(`| ${title} | \`${own ? dir : dst}\` | ${lastTs} |`);
  if (DRY) continue;
  try {
    if (own) { gitExclude(dir); agentsLink(dir); }
    mkdirSync(dirname(dst), { recursive: true });
    writeFileSync(dst + ".tmp", r.md);
    renameSync(dst + ".tmp", dst);
  } catch (e) { console.error(`!! ${title}: ${e}`); }
}

// Реестр проектов: по нему любой агент (Claude, Harness, Codex) находит папку проекта по названию.
if (!ONLY && !DRY && registry.length) {
  const reg = [
    "# Реестр проектов", "",
    "Автоматически, при каждом полном прогоне выгрузки переписок (`cc-dashboard/tools/export-transcripts.ts`).",
    "Папка — та, где лежат `CLAUDE.md` / `AGENTS.md` проекта и `_история_сессии/`. Не редактировать.", "",
    "| Проект (сессия Claude) | Папка | Последняя активность |", "|---|---|---|",
    ...registry.sort((a, b) => b.split("|")[3].localeCompare(a.split("|")[3])), "",
  ].join("\n");
  try { mkdirSync(FALLBACK_DIR, { recursive: true }); writeFileSync(join(FALLBACK_DIR, "Реестр проектов.md"), reg); } catch (e) { console.error(`!! реестр: ${e}`); }
}
