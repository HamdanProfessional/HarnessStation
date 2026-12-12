import { invoke } from "@tauri-apps/api/core";
import { fetch } from "@tauri-apps/plugin-http";
import { BROWSER_TOOLS, isBrowserTool, runBrowserTool } from "./browserTools";
import { MCP_GATEWAY_TOOLS } from "./mcpGateway";
import type { TodoItem, Tool, ToolSet } from "./types";
import { capOutput, PREVIEW, readStash } from "./toolOutputStore";
import { planPatches } from "./patch";

/** Ready-made tool sets shipped with the app (always available, non-deletable). */
/** The four media-generation tools, which stand or fall together (one engine config powers all). */
export const MEDIA_TOOL_IDS = ["generate_image", "generate_speech", "generate_video", "generate_3d"] as const;

export const BUILTIN_TOOLSETS: ToolSet[] = [
  {
    id: "browser",
    name: "Browser",
    toolIds: [
      "open_url",
      "read_all_text",
      "find_text",
      "list_buttons",
      "click_button",
      "take_screenshot",
      "read_screenshot",
      "open_new_tab",
      "list_tabs",
      "change_tab",
      "close_tab",
      "close_browser",
    ],
  },
  {
    id: "builtin-research",
    name: "Research",
    toolIds: ["web_search", "fetch_page", "http_request", "get_current_time"],
  },
  {
    id: "builtin-media",
    name: "Media generation",
    toolIds: [...MEDIA_TOOL_IDS],
  },
  {
    id: "builtin-coding",
    name: "Coding agent",
    toolIds: [
      "grep_files",
      "edit_file",
      "apply_patch",
      "read_file",
      "write_file",
      "create_folder",
      "delete_path",
      "list_folder",
      "find_files",
      "run_terminal",
    ],
  },
  {
    id: "builtin-planning",
    name: "Planning",
    toolIds: ["todo_write"],
  },
  {
    id: "builtin-selfservice",
    name: "Self-service tooling",
    toolIds: ["find_tools", "enable_tool", "use_skill", "list_secrets"],
  },
  {
    id: "builtin-mcp",
    name: "MCP servers",
    toolIds: ["mcp_servers", "mcp_tools", "mcp_describe", "mcp_call"],
  },
  {
    id: "builtin-swarm",
    name: "Swarm (multi-agent)",
    toolIds: ["swarm_spawn", "swarm_send", "swarm_status", "side_panel"],
  },
  {
    id: "builtin-channels",
    name: "Channels (Telegram / Discord)",
    toolIds: ["telegram_send", "discord_send"],
  },
];

/**
 * Tools that only observe. Plan mode offers exactly these, so "investigate and
 * propose a plan" cannot quietly turn into an edit. MCP discovery is allowed;
 * `mcp_call`, `enable_tool` and every write/terminal/browser action are not.
 */
export const PLAN_MODE_TOOL_IDS = new Set([
  "ask_user",
  "todo_write",
  "read_tool_output",
  "read_file",
  "list_folder",
  "find_files",
  "grep_files",
  "web_search",
  "fetch_page",
  "get_current_time",
  "find_tools",
  "list_secrets",
  "use_skill",
  "mcp_servers",
  "mcp_tools",
  "mcp_describe",
]);

export interface FsEntry {
  name: string;
  isDirectory: boolean;
}

/** Filesystem + terminal helpers bound to a working directory `base` (empty = home). */
function makeFs(base: string) {
  return {
    read: (path: string) => invoke<string>("fs_read", { base, path }),
    write: (path: string, content: string) => invoke("fs_write", { base, path, content, append: false }),
    append: (path: string, content: string) => invoke("fs_write", { base, path, content, append: true }),
    mkdir: (path: string) => invoke("fs_mkdir", { base, path }),
    remove: (path: string) => invoke("fs_remove", { base, path }),
    exists: (path: string) => invoke<boolean>("fs_exists", { base, path }),
    list: async (path: string): Promise<FsEntry[]> => {
      const rows = await invoke<{ name: string; dir: boolean }[]>("fs_list", { base, path });
      return rows.map((r) => ({ name: r.name, isDirectory: r.dir }));
    },
  };
}

async function runTerminal(base: string, command: string): Promise<string> {
  const res = await invoke<{ stdout: string; stderr: string; code: number }>("run_command", {
    command,
    cwd: base,
  });
  const parts: string[] = [];
  if (res.stdout.trim()) parts.push(res.stdout.trimEnd());
  if (res.stderr.trim()) parts.push(`[stderr]\n${res.stderr.trimEnd()}`);
  if (!res.stdout.trim() && !res.stderr.trim()) {
    parts.push(res.code === 0 ? "(command succeeded with no output)" : "(no output)");
  }
  parts.push(`[exit code ${res.code}]`);
  return parts.join("\n");
}

/** Built-in system tools. Their code is visible/copyable in the Tools tab. */
export const BUILTIN_TOOLS: Tool[] = [
  {
    id: "ask_user",
    name: "ask_user",
    description:
      "Ask the user a question and wait for their answer. Use this when you hit a real fork that changes what you do next and you cannot resolve it from the conversation." +
      "\n\nUsage:" +
      "\n- Offer 2-4 concrete options. If you recommend one, put it first and add \"(Recommended)\" to its label." +
      "\n- A \"type your own answer\" box is added automatically, so do not include an \"Other\" or catch-all option." +
      "\n- The answer comes back as the tool result and you carry on in the same turn, so this costs the user one click rather than a whole round trip." +
      "\n- Do not use it for things you can decide yourself, look up with another tool, or for confirming you should continue.",
    parameters: {
      type: "object",
      properties: {
        question: { type: "string", description: "The question, ending in a question mark" },
        options: {
          type: "array",
          items: { type: "string" },
          description: "2-4 concrete choices. Omit to ask for free text only.",
        },
      },
      required: ["question"],
    },
    code: "", // handled directly in executeTool — it waits on the UI
    builtin: true,
  },
  {
    id: "todo_write",
    name: "todo_write",
    description:
      "Create or replace the task list shown above the conversation. Use it for work that takes several steps: keep items concrete, mark exactly one in_progress, and update statuses as you finish each one." +
      "\n\nUsage:" +
      "\n- Send the whole list each time; it replaces the previous one." +
      "\n- Keep the same ids when updating an existing item so the UI can track it." +
      "\n- Mark an item done as soon as its work is complete; do not wait until the end." +
      "\n- An empty list clears the panel. Use cancelled for work the user abandons.",
    parameters: {
      type: "object",
      properties: {
        todos: {
          type: "array",
          items: {
            type: "object",
            properties: {
              id: { type: "string", description: "Stable short id, e.g. t1" },
              text: { type: "string", description: "One concrete task" },
              status: {
                type: "string",
                enum: ["pending", "in_progress", "done", "cancelled"],
              },
            },
            required: ["id", "text", "status"],
          },
        },
      },
      required: ["todos"],
    },
    code: "", // handled directly in executeTool — it updates the chat's todo list
    builtin: true,
  },
  {
    id: "read_tool_output",
    name: "read_tool_output",
    description:
      "Reads the rest of a tool result that was too long to return in full." +
      "\n\nUsage:" +
      "\n- When a tool result ends with a read_tool_output hint, call this with the id it gave you to continue from where it stopped." +
      "\n- Returns up to `limit` characters (default 8000) from `offset`, and reports the next offset when more remains." +
      "\n- Ids last for this session only. If one has expired, run the original tool again.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "The id from the truncation notice, e.g. out_3" },
        offset: { type: "number", description: "Character offset to read from (default 0)" },
        limit: { type: "number", description: "How many characters to return (default 8000)" },
      },
      required: ["id"],
    },
    code: "", // handled directly in executeTool — it reads process-local state
    builtin: true,
  },
  {
    id: "get_current_time",
    name: "get_current_time",
    description: "Returns the current local date and time.",
    parameters: { type: "object", properties: {}, required: [] },
    code: `return new Date().toString();`,
    builtin: true,
  },
  {
    id: "telegram_send",
    name: "telegram_send",
    description:
      "Send a message to a Telegram chat through the configured bot. Use to proactively message a user or group by their chat id (a number, or @channelusername).",
    parameters: {
      type: "object",
      properties: {
        chat_id: { type: "string", description: "Telegram chat id (number) or @channelusername." },
        text: { type: "string", description: "Message text (max 4096 chars)." },
      },
      required: ["chat_id", "text"],
    },
    code: "",
    builtin: true,
    group: "Channels",
  },
  {
    id: "discord_send",
    name: "discord_send",
    description:
      "Send a message to a Discord channel through the configured bot. Use to proactively post in a channel by its channel id.",
    parameters: {
      type: "object",
      properties: {
        channel_id: { type: "string", description: "Discord channel id (a numeric snowflake)." },
        text: { type: "string", description: "Message content (max 2000 chars)." },
      },
      required: ["channel_id", "text"],
    },
    code: "",
    builtin: true,
    group: "Channels",
  },
  {
    id: "list_secrets",
    name: "list_secrets",
    description:
      "List the user's saved secrets (API keys, tokens) by reference name and description — never their values. " +
      "To use one, write its placeholder like {{CLOUDFLARE_API_TOKEN}} into any file you create, command you run, " +
      "or HTTP request you make; the app substitutes the real value at run time. You never see the value and it " +
      "never appears in the conversation, so it can't be leaked. Call this when the user says a key is 'saved' or " +
      "asks you to use one of their credentials.",
    parameters: { type: "object", properties: {}, required: [] },
    code: "", // handled directly in executeTool
    builtin: true,
    group: "Secrets",
  },
  // `calculate` was removed deliberately: a one-line JS eval taught models to
  // outsource arithmetic they can do (or should show work for), added an
  // arbitrary-expression execution surface, and its niche on tiny local models
  // is covered by run_terminal + a real interpreter.
  {
    id: "create_folder",
    name: "create_folder",
    description:
      "Creates a folder (and any missing parents). Path is relative to the user's home folder, e.g. Desktop/notes.",
    parameters: {
      type: "object",
      properties: { path: { type: "string", description: "Folder path relative to home" } },
      required: ["path"],
    },
    code: `await ctx.fs.mkdir(args.path);
return "Created folder " + args.path;`,
    builtin: true,
  },
  {
    id: "write_file",
    name: "write_file",
    description:
      "Writes text content to a file (creates or overwrites; set append=true to append). Path is relative to the user's home folder.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "File path relative to home, e.g. Desktop/todo.txt" },
        content: { type: "string", description: "Text content to write" },
        append: { type: "boolean", description: "Append instead of overwrite (default false)" },
      },
      required: ["path", "content"],
    },
    code: `if (args.append) { await ctx.fs.append(args.path, args.content); }
else { await ctx.fs.write(args.path, args.content); }
return "Wrote " + args.content.length + " chars to " + args.path;`,
    builtin: true,
  },
  {
    id: "read_file",
    name: "read_file",
    description:
      "Reads a text file. Path is relative to the user's home folder.\n\n" +
      "Usage:\n" +
      "- Returns up to 8000 characters starting at `offset` (default 0).\n" +
      "- If the result ends in [truncated], the file continues — call again with `offset` set to the character number it reports.\n" +
      "- To find something specific in a large file, use grep_files first and read around the line it reports, rather than paging through the whole file.\n" +
      "- Reading several files? Call this tool once per file in the same response, not one per turn.\n" +
      "- Prefer one large read over repeated small ones.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "File path relative to home" },
        offset: {
          type: "number",
          description: "Character offset to start from. Omit to start at the beginning.",
        },
      },
      required: ["path"],
    },
    // Paging exists because the previous version sliced at 8000 and discarded
    // the rest, which made anything longer permanently unreadable however the
    // model was prompted.
    code: `const text = await ctx.fs.read(args.path);
const start = Math.max(0, Math.floor(args.offset || 0));
if (start >= text.length && text.length > 0) {
  return "[offset " + start + " is past the end of the file, which is " + text.length + " characters]";
}
const slice = text.slice(start, start + 8000);
const end = start + slice.length;
return end < text.length
  ? slice + "\\n...[truncated at character " + end + " of " + text.length + "; call again with offset=" + end + "]"
  : slice;`,
    builtin: true,
  },
  {
    id: "delete_path",
    name: "delete_path",
    description:
      "Deletes a file or folder (recursively). Path is relative to the user's home folder. Use with care.",
    parameters: {
      type: "object",
      properties: { path: { type: "string", description: "File or folder path relative to home" } },
      required: ["path"],
    },
    code: `if (!(await ctx.fs.exists(args.path))) return "Not found: " + args.path;
await ctx.fs.remove(args.path);
return "Deleted " + args.path;`,
    builtin: true,
  },
  {
    id: "list_folder",
    name: "list_folder",
    description:
      "Lists the files and subfolders in a folder. Path is relative to the user's home folder ('' or '.' = home itself).",
    parameters: {
      type: "object",
      properties: { path: { type: "string", description: "Folder path relative to home" } },
      required: ["path"],
    },
    code: `const path = !args.path || args.path === "." ? "" : args.path;
const entries = await ctx.fs.list(path || ".");
return entries
  .map((e) => (e.isDirectory ? "[dir] " : "[file] ") + e.name)
  .sort()
  .join("\\n") || "(empty folder)";`,
    builtin: true,
  },
  {
    id: "run_terminal",
    name: "run_terminal",
    description:
      "Runs a PowerShell command in the chat's working directory and returns its output (stdout, stderr, exit code). Write the PowerShell command directly, e.g. 'Get-ChildItem Desktop' or 'python script.py' — do NOT wrap it in another 'powershell -command \"...\"'. Pipes and quotes work normally. 60s timeout.",
    parameters: {
      type: "object",
      properties: { command: { type: "string", description: "The PowerShell command to run" } },
      required: ["command"],
    },
    code: `return await ctx.term(args.command);`,
    builtin: true,
  },
  {
    id: "find_files",
    name: "find_files",
    description:
      "Recursively searches a folder for files/folders whose name contains the given text (case-insensitive). Returns up to 100 matches. Folder path is relative to the user's home folder.",
    parameters: {
      type: "object",
      properties: {
        folder: { type: "string", description: "Folder to search in, relative to home" },
        query: { type: "string", description: "Name text to match" },
      },
      required: ["folder", "query"],
    },
    code: `const matches = [];
const q = args.query.toLowerCase();
async function walk(dir, depth) {
  if (depth > 6 || matches.length >= 100) return;
  let entries;
  try { entries = await ctx.fs.list(dir); } catch { return; }
  for (const e of entries) {
    if (matches.length >= 100) return;
    const full = dir + "/" + e.name;
    if (e.name.toLowerCase().includes(q)) matches.push((e.isDirectory ? "[dir] " : "[file] ") + full);
    if (e.isDirectory && !e.name.startsWith(".") && e.name !== "node_modules") await walk(full, depth + 1);
  }
}
await walk(args.folder, 0);
return matches.length ? matches.join("\\n") : "No matches for '" + args.query + "' in " + args.folder;`,
    builtin: true,
  },
  {
    id: "web_search",
    name: "web_search",
    description:
      "Searches the web and returns the top results (title, URL, snippet). Use for current events, facts, docs, or anything beyond your training data. Free, no API key.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query" },
        count: { type: "integer", description: "Number of results (default 6)" },
      },
      required: ["query"],
    },
    code: `const res = await ctx.fetch("https://html.duckduckgo.com/html/?q=" + encodeURIComponent(args.query), { headers: { "User-Agent": "Mozilla/5.0" } });
const html = await res.text();
const out = [];
const re = /<a[^>]*class="result__a"[^>]*href="([^"]+)"[^>]*>([\\s\\S]*?)<\\/a>/g;
const sre = /class="result__snippet"[^>]*>([\\s\\S]*?)<\\/a>/g;
const snips = []; let s; while ((s = sre.exec(html))) snips.push(s[1].replace(/<[^>]+>/g, "").replace(/&amp;/g,"&").trim());
let m; const max = args.count || 6;
while ((m = re.exec(html)) && out.length < max) {
  let url = m[1]; const u = /uddg=([^&]+)/.exec(url); if (u) url = decodeURIComponent(u[1]);
  const title = m[2].replace(/<[^>]+>/g, "").replace(/&amp;/g,"&").trim();
  out.push((out.length+1) + ". " + title + "\\n   " + url + "\\n   " + (snips[out.length] || ""));
}
return out.length ? out.join("\\n\\n") : "No results found.";`,
    builtin: true,
  },
  {
    id: "fetch_page",
    name: "fetch_page",
    description:
      "Fetches a web page and returns its readable text, with scripts, styles and markup stripped. This is the right tool for an article or docs page found via web_search.\n\n" +
      "Usage:\n" +
      "- Returns up to `max` characters (default 8000) starting at `offset` (default 0); if it ends in [truncated], call again with the offset it reports.\n" +
      "- Reading several pages? Call this tool once per URL in the same response.\n" +
      "- Use http_request when you need the raw HTML, custom headers, or a method other than GET.",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string", description: "The URL to read" },
        max: { type: "integer", description: "Max characters to return (default 8000)" },
        offset: {
          type: "number",
          description: "Character offset into the stripped text. Omit to start at the beginning.",
        },
      },
      required: ["url"],
    },
    code: `const res = await ctx.fetch(args.url, { headers: { "User-Agent": "Mozilla/5.0" } });
let html = await res.text();
html = html.replace(/<script[\\s\\S]*?<\\/script>/gi, " ").replace(/<style[\\s\\S]*?<\\/style>/gi, " ").replace(/<!--[\\s\\S]*?-->/g, " ");
const text = html.replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/\\s+/g, " ").trim();
const start = Math.max(0, Math.floor(args.offset || 0));
const slice = text.slice(start, start + (args.max || 8000));
const end = start + slice.length;
return end < text.length
  ? slice + "\\n...[truncated at character " + end + " of " + text.length + "; call again with offset=" + end + "]"
  : slice;`,
    builtin: true,
  },
  {
    id: "http_request",
    name: "http_request",
    description:
      "Makes an HTTP request with any method, headers, and body. Use to call REST APIs (returns status + response body) or to fetch a URL's raw HTML.\n\n" +
      "Usage:\n" +
      "- Returns up to 6000 characters of the body starting at `offset` (default 0); if it ends in [truncated], call again with the offset it reports.\n" +
      "- For an article or docs page, use fetch_page instead — it strips the markup.\n" +
      "- Fetching several URLs? Call this tool once per URL in the same response.",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string" },
        method: { type: "string", description: "GET, POST, PUT, DELETE, ... (default GET)" },
        headers: { type: "object", description: "Request headers" },
        body: { type: "string", description: "Request body (string or JSON string)" },
        offset: {
          type: "number",
          description: "Character offset into the response body. Omit to start at the beginning.",
        },
      },
      required: ["url"],
    },
    code: `const opts = { method: args.method || "GET", headers: args.headers || {} };
if (args.body != null) opts.body = typeof args.body === "string" ? args.body : JSON.stringify(args.body);
const res = await ctx.fetch(args.url, opts);
const text = await res.text();
const start = Math.max(0, Math.floor(args.offset || 0));
const slice = text.slice(start, start + 6000);
const end = start + slice.length;
const head = "HTTP " + res.status + (start > 0 ? " [from character " + start + "]" : "") + "\\n";
return end < text.length
  ? head + slice + "\\n...[truncated at character " + end + " of " + text.length + "; call again with offset=" + end + "]"
  : head + slice;`,
    builtin: true,
  },
  {
    id: "grep_files",
    name: "grep_files",
    description:
      "Searches file CONTENTS recursively for a regex pattern in the working directory and returns matching lines as file:line: text (up to 100). The code-search power tool.",
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Regex (or plain text) to search for" },
        folder: { type: "string", description: "Folder to search, relative to the working dir (default: whole dir)" },
      },
      required: ["pattern"],
    },
    code: `const matches = [];
let re; try { re = new RegExp(args.pattern, "i"); } catch { re = new RegExp(args.pattern.replace(/[.*+?^\${}()|[\\]\\\\]/g, "\\\\$&"), "i"); }
const exts = /\\.(txt|md|mdx|js|ts|tsx|jsx|py|json|html|css|scss|c|cpp|h|hpp|java|go|rs|rb|php|sh|ps1|yaml|yml|xml|toml|ini|csv|log|sql|vue|svelte)$/i;
async function walk(dir, depth) {
  if (depth > 6 || matches.length >= 100) return;
  let entries; try { entries = await ctx.fs.list(dir || "."); } catch { return; }
  for (const e of entries) {
    if (matches.length >= 100) return;
    const full = dir ? dir + "/" + e.name : e.name;
    if (e.isDirectory) { if (!e.name.startsWith(".") && e.name !== "node_modules" && e.name !== "dist" && e.name !== "target") await walk(full, depth + 1); continue; }
    if (!exts.test(e.name)) continue;
    let content; try { content = await ctx.fs.read(full); } catch { continue; }
    const lines = content.split("\\n");
    for (let i = 0; i < lines.length; i++) { if (re.test(lines[i])) { matches.push(full + ":" + (i + 1) + ": " + lines[i].trim().slice(0, 200)); if (matches.length >= 100) break; } }
  }
}
await walk(args.folder || "", 0);
return matches.length ? matches.join("\\n") : "No matches for /" + args.pattern + "/";`,
    builtin: true,
  },
  {
    id: "edit_file",
    name: "edit_file",
    description:
      "Makes a precise edit to a text file by replacing an exact snippet. old_text must match exactly and be unique (or set all=true to replace every occurrence). Ideal for code changes. Path is relative to the working dir.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        old_text: { type: "string", description: "Exact text to find" },
        new_text: { type: "string", description: "Replacement text" },
        all: { type: "boolean", description: "Replace all occurrences (default false)" },
      },
      required: ["path", "old_text", "new_text"],
    },
    code: `const content = await ctx.fs.read(args.path);
const parts = content.split(args.old_text);
const count = parts.length - 1;
if (count === 0) return "Error: old_text not found in " + args.path;
if (count > 1 && !args.all) return "Error: old_text appears " + count + " times — make it unique or set all=true.";
const next = args.all ? parts.join(args.new_text) : content.replace(args.old_text, args.new_text);
await ctx.fs.write(args.path, next);
return "Edited " + args.path + " (" + count + " replacement" + (count > 1 ? "s" : "") + ")";`,
    builtin: true,
  },
  {
    id: "apply_patch",
    name: "apply_patch",
    description:
      "Apply exact-text changes to one or more files in a single all-or-nothing call. Use this for a multi-file edit; use edit_file for a single change." +
      "\n\nUsage:" +
      "\n- Read every file first. `old_text` must match exactly once per change; include surrounding context when a line is not unique." +
      "\n- Changes to the same file are applied in order." +
      "\n- If any file is missing or any snippet is absent/ambiguous, nothing is written and the errors list every bad change.",
    parameters: {
      type: "object",
      properties: {
        changes: {
          type: "array",
          items: {
            type: "object",
            properties: {
              path: { type: "string", description: "File path relative to the working dir" },
              old_text: { type: "string", description: "Exact text to replace" },
              new_text: { type: "string", description: "Replacement text" },
            },
            required: ["path", "old_text", "new_text"],
          },
        },
      },
      required: ["changes"],
    },
    code: "", // handled directly in executeToolInner — needs all-or-nothing fs writes
    builtin: true,
  },
  // `wikipedia` was removed deliberately: it is web_search + fetch_page with a
  // single-site special case baked in. The general pair reaches the same
  // summary, works for every site, and costs one less schema in every request.
  {
    id: "generate_image",
    name: "generate_image",
    description:
      "Generate an image from a text prompt using the configured image model. The image is shown to the user automatically. Return a rich, detailed prompt.",
    parameters: {
      type: "object",
      properties: { prompt: { type: "string", description: "Detailed description of the image to create." } },
      required: ["prompt"],
    },
    code: "",
    builtin: true,
    group: "Media",
  },
  {
    id: "generate_speech",
    name: "generate_speech",
    description:
      "Synthesize speech (text-to-speech) from text using the configured voice model. The audio is played for the user automatically.",
    parameters: {
      type: "object",
      properties: { text: { type: "string", description: "The text to speak." } },
      required: ["text"],
    },
    code: "",
    builtin: true,
    group: "Media",
  },
  {
    id: "generate_video",
    name: "generate_video",
    description:
      "Generate a short video from a text prompt using the configured video model. The video is shown to the user automatically.",
    parameters: {
      type: "object",
      properties: { prompt: { type: "string", description: "Detailed description of the video to create." } },
      required: ["prompt"],
    },
    code: "",
    builtin: true,
    group: "Media",
  },
  {
    id: "use_skill",
    name: "use_skill",
    description:
      "Load a skill's full instructions before doing the work it covers. Pass the skill id shown in the available-skills list.",
    parameters: {
      type: "object",
      properties: { name: { type: "string", description: "The skill id, e.g. deep-research" } },
      required: ["name"],
    },
    code: "",
    builtin: true,
    group: "Skills",
  },
  {
    id: "find_tools",
    name: "find_tools",
    description:
      "Search every tool this app can offer — switched-on tools, tools that are off, MCP servers that aren't connected, and MCP servers from the directory that aren't installed yet. Use it whenever you lack a capability you need, before telling the user you can't do something. Returns exact names plus whether each is on, off, not connected, or not installed.",
    parameters: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "What you need to do, e.g. 'send email', 'read a PDF', 'query postgres'.",
        },
      },
      required: ["query"],
    },
    code: "",
    builtin: true,
    group: "Tooling",
  },
  {
    id: "enable_tool",
    name: "enable_tool",
    description:
      "Switch on a capability you found with find_tools. Pass the exact tool name to enable a tool, 'server:<id>' to connect an MCP server the user already has, or 'install:<Name>' to add one from the directory. Credential-free tools turn on immediately; risky ones, and every directory install, ask the user first. After installing a server, call find_tools again to see the tools it brought in.",
    parameters: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "Exact tool name from find_tools, or server:<id>, or install:<Name>.",
        },
        reason: { type: "string", description: "One line on why you need it — shown to the user." },
      },
      required: ["name"],
    },
    code: "",
    builtin: true,
    group: "Tooling",
  },
  {
    id: "swarm_spawn",
    name: "swarm_spawn",
    description:
      "Spawn helper agents to work on independent subtasks at the same time, and wait for all of them. You become the coordinator. Use it when a job splits cleanly into parts that don't depend on each other; don't use it for steps that must happen in order.",
    parameters: {
      type: "object",
      properties: {
        tasks: {
          type: "array",
          items: { type: "string" },
          description: "One self-contained instruction per helper. Each must stand alone.",
        },
        agent: {
          type: "string",
          description: "Optional name of a configured agent to use for the helpers.",
        },
      },
      required: ["tasks"],
    },
    code: "",
    builtin: true,
    group: "Swarm",
  },
  {
    id: "swarm_send",
    name: "swarm_send",
    description:
      "Message another agent running right now. Use their name, or \"*\" to broadcast to all of them. Use this to hand off findings or warn others before you change something shared.",
    parameters: {
      type: "object",
      properties: {
        to: { type: "string", description: 'Agent name, session id, or "*" for everyone.' },
        message: { type: "string" },
      },
      required: ["to", "message"],
    },
    code: "",
    builtin: true,
    group: "Swarm",
  },
  {
    id: "swarm_status",
    name: "swarm_status",
    description:
      "List the agents running alongside you and read any pending messages or notices that a file you read has since been modified.",
    parameters: { type: "object", properties: {} },
    code: "",
    builtin: true,
    group: "Swarm",
  },
  {
    id: "side_panel",
    name: "side_panel",
    description:
      "Show something to the user in the side panel next to the chat: a file (kept live as it changes), a diff, or markdown/mermaid you write. Use it for anything worth keeping on screen while you work — a plan, a diagram, the file you're editing.",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string", description: "Heading for the panel." },
        file: { type: "string", description: "Path to display live. Omit if passing content." },
        content: { type: "string", description: "Markdown (mermaid code fences render as diagrams)." },
        mode: {
          type: "string",
          enum: ["markdown", "code", "diff"],
          description: "How to render it. Defaults to markdown, or code when a file is given.",
        },
        clear: { type: "boolean", description: "Close the panel." },
      },
      required: [],
    },
    code: "",
    builtin: true,
    group: "UI",
  },
  {
    id: "generate_3d",
    name: "generate_3d",
    description:
      "Generate a 3D model (mesh, e.g. .glb) from a text prompt using the configured 3D model. Returns a link to the generated model file.",
    parameters: {
      type: "object",
      properties: { prompt: { type: "string", description: "Detailed description of the 3D object to create." } },
      required: ["prompt"],
    },
    code: "",
    builtin: true,
    group: "Media",
  },
  // Four tools stand in for every connected MCP server's tools; see mcpGateway.ts.
  ...MCP_GATEWAY_TOOLS,
  // Drive the user's real browser through the extension; see browserTools.ts.
  ...BROWSER_TOOLS,
];

const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;

export interface ToolContext {
  fetch: typeof fetch;
  fs: ReturnType<typeof makeFs>;
  term: (command: string) => Promise<string>;
  cwd: string;
}

/** Derive an OpenAI-Agents-SDK-style schema from a Python function's signature + docstring. */
export async function detectPythonSchema(code: string): Promise<{
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}> {
  const { invoke } = await import("@tauri-apps/api/core");
  const raw = await invoke<string>("python_schema", { code });
  const parsed = JSON.parse(raw);
  if (parsed.error) throw new Error(parsed.error);
  return parsed;
}

/**
 * Execute a tool, with the secrets vault wrapped around it: `{{REF}}`
 * placeholders in the arguments are swapped for real values just before the tool
 * runs, and every known secret value is scrubbed from the result before the
 * model reads it. So a saved key reaches the file/command/request it's meant for
 * and never enters the transcript. See secrets.ts.
 */
export async function executeTool(
  tool: Tool,
  args: Record<string, unknown>,
  cwd = "",
  media?: import("./media").MediaConfig,
  target?: import("./toolDiscovery").ToolTarget,
  sessionId?: string,
  onTodos?: (todos: TodoItem[]) => void,
): Promise<string> {
  if (tool.id === "todo_write") {
    const raw = Array.isArray(args.todos) ? args.todos : [];
    const statuses = new Set(["pending", "in_progress", "done", "cancelled"]);
    const todos: TodoItem[] = [];
    for (const item of raw.slice(0, 200)) {
      if (!item || typeof item !== "object") continue;
      const row = item as Record<string, unknown>;
      const text = typeof row.text === "string" ? row.text.trim() : "";
      const status = typeof row.status === "string" && statuses.has(row.status) ? row.status : "pending";
      if (!text) continue;
      todos.push({
        id: (typeof row.id === "string" && row.id.trim()) || `t${todos.length + 1}`,
        text: text.slice(0, 500),
        status: status as TodoItem["status"],
      });
    }
    if (!onTodos) return "Todo list updated, but this context has no visible task panel.";
    onTodos(todos);
    if (!todos.length) return "Todo list cleared.";
    return [
      `Todo list updated (${todos.length}):`,
      ...todos.map((t) => `- [${t.status}] ${t.text}`),
    ].join("\n");
  }
  if (tool.id === "ask_user") {
    // Blocks until the user clicks. Deliberately outside the 30s sandbox
    // timeout below — a person is allowed to take longer than a script.
    const { ask } = await import("./askUser");
    return ask({
      question: String(args.question ?? "").trim() || "Which would you prefer?",
      options: Array.isArray(args.options) ? args.options.map(String) : [],
      chatId: target?.kind === "chat" ? target.id : "",
    });
  }
  if (tool.id === "read_tool_output") {
    const page = readStash(
      String(args.id ?? ""),
      Number(args.offset ?? 0),
      Number(args.limit ?? PREVIEW),
    );
    if (!page) {
      return `No stored output with id "${args.id}". Ids last for this session only — run the original tool again.`;
    }
    return page.next === null
      ? page.text
      : `${page.text}

...[more remains; continue with offset=${page.next} of ${page.length}]`;
  }
  if (tool.id === "list_secrets") {
    const { listSecretsForModel } = await import("./secrets");
    return listSecretsForModel();
  }
  if (tool.id === "telegram_send" || tool.id === "discord_send") {
    const { sendVia } = await import("./channels");
    const kind = tool.id === "telegram_send" ? "telegram" : "discord";
    const target = String(args.chat_id ?? args.channel_id ?? "");
    return sendVia(kind, target, String(args.text ?? ""));
  }
  const { resolveSecretsInArgs, redactSecrets } = await import("./secrets");
  // Guardrails & hooks — only pull in the hooks module when the user has actually
  // configured a tool policy or a webhook, so the common path stays cheap.
  const { useStore } = await import("./store");
  const gs = useStore.getState().settings;
  const presetActive =
    (gs.toolSandbox && gs.toolSandbox !== "full-access") ||
    (gs.toolApproval && gs.toolApproval !== "full-auto");
  if (presetActive || (gs.blockTools?.length ?? 0) + (gs.confirmTools?.length ?? 0) + (gs.guardrails?.length ?? 0) > 0) {
    const { guardTool } = await import("./hooks");
    const gate = await guardTool(tool.id, args);
    if (gate !== "allow") return gate;
  }
  if ((gs.webhooks?.length ?? 0) > 0) {
    const { fireHook } = await import("./hooks");
    fireHook("tool-call", { tool: tool.id });
  }
  const resolvedArgs = await resolveSecretsInArgs(args);
  const out = await executeToolInner(tool, resolvedArgs, cwd, media, target, sessionId);
  return redactSecrets(out);
}

/** The dispatch itself; executeTool wraps it with secret resolution/redaction. */
async function executeToolInner(
  tool: Tool,
  args: Record<string, unknown>,
  cwd = "",
  media?: import("./media").MediaConfig,
  target?: import("./toolDiscovery").ToolTarget,
  sessionId?: string,
): Promise<string> {
  // Swarm bookkeeping: note which files this session depends on so other running
  // agents can be told when one of them changes underneath them.
  if (sessionId) {
    const { trackToolFile } = await import("./swarm");
    trackToolFile(sessionId, tool.id, args);
  }

  if (tool.id === "swarm_send" || tool.id === "swarm_status") {
    const { sendMessage, takeInbox, describe } = await import("./swarm");
    if (!sessionId) return "Swarm tools only work inside a running agent session.";
    if (tool.id === "swarm_send") {
      return sendMessage(sessionId, String(args.to ?? "*"), String(args.message ?? ""));
    }
    const pending = takeInbox(sessionId);
    return `Running alongside you: ${describe(sessionId)}${pending ? `\n\n${pending}` : "\n\nNo pending messages."}`;
  }

  if (tool.id === "side_panel") {
    const { setSidePanel } = await import("./sidePanel");
    return setSidePanel(args, cwd);
  }

  if (tool.id === "apply_patch") {
    const raw = Array.isArray(args.changes) ? args.changes : [];
    const changes = raw
      .filter((c): c is Record<string, unknown> => !!c && typeof c === "object")
      .map((c) => ({
        path: String(c.path ?? ""),
        oldText: String(c.old_text ?? ""),
        newText: String(c.new_text ?? ""),
      }));
    if (!changes.length) return "Error: changes[] is empty; nothing to apply.";
    const fs = makeFs(cwd);
    const files: Record<string, string> = {};
    for (const change of changes) {
      const path = change.path.trim();
      if (!path || path in files) continue;
      try {
        files[path] = await fs.read(path);
      } catch {
        return `Error: could not read ${path}; no changes were applied.`;
      }
    }
    const plan = planPatches(files, changes);
    if (plan.errors.length) {
      return ["Error: no changes were applied.", ...plan.errors.map((e) => `- ${e}`)].join("\n");
    }
    for (const file of plan.plans) await fs.write(file.path, file.content);
    return `Applied ${changes.length} change(s) across ${plan.plans.length} file(s): ${plan.plans
      .map((p) => p.path)
      .join(", ")}`;
  }

  if (tool.id === "find_tools" || tool.id === "enable_tool") {
    const { findTools, enableTool } = await import("./toolDiscovery");
    const where = target ?? { kind: "voice" as const };
    return tool.id === "find_tools"
      ? findTools(String(args.query ?? args.q ?? ""), where)
      : enableTool(String(args.name ?? args.tool ?? ""), String(args.reason ?? ""), where);
  }
  if (tool.id === "use_skill") {
    const { loadSkillBody } = await import("./skills");
    return loadSkillBody(String(args.name ?? args.skill ?? ""));
  }
  if (
    tool.id === "generate_image" ||
    tool.id === "generate_speech" ||
    tool.id === "generate_video" ||
    tool.id === "generate_3d"
  ) {
    const kind =
      tool.id === "generate_image"
        ? "image"
        : tool.id === "generate_speech"
          ? "audio"
          : tool.id === "generate_video"
            ? "video"
            : "3d";
    const prompt = String(args.prompt ?? args.text ?? "");
    const { runMediaTool } = await import("./media");
    return runMediaTool(kind, prompt, media ?? { models: [], defaults: {} });
  }
  if (isBrowserTool(tool.id)) return runBrowserTool(tool.id, args);

  const { parseMcpToolId, mcpCallTool } = await import("./mcp");

  // Progressive MCP disclosure: four cheap tools stand in for every server's
  // tools, so connecting servers costs no context until the model looks.
  const { isMcpGatewayTool } = await import("./mcpGateway");
  if (isMcpGatewayTool(tool.id)) {
    const gw = await import("./mcpGateway");
    const { useStore } = await import("./store");
    const servers = gw.groupByServer(useStore.getState().mcpTools);
    if (tool.id === "mcp_servers") return gw.listServers(servers);
    if (tool.id === "mcp_tools") {
      return gw.listTools(servers, String(args.server ?? ""), String(args.query ?? ""));
    }
    if (tool.id === "mcp_describe") {
      const wanted = Array.isArray(args.tools) ? args.tools.map(String) : [];
      return gw.describeTools(servers, String(args.server ?? ""), wanted);
    }
    // mcp_call: resolve the server+tool the model named to a registered tool id.
    const target = gw.resolveCall(servers, String(args.server ?? ""), String(args.tool ?? ""));
    if (typeof target === "string") return target; // an explanatory error
    const callArgs = (args.args ?? {}) as Record<string, unknown>;
    const ref = parseMcpToolId(target.id);
    return ref ? mcpCallTool(ref.serverId, ref.toolName, callArgs) : "Error: bad MCP tool id.";
  }

  const mcp = parseMcpToolId(tool.id);
  if (mcp) return mcpCallTool(mcp.serverId, mcp.toolName, args);
  if (tool.runtime === "python") {
    return invoke<string>("python_run", {
      code: tool.code,
      func: tool.name,
      args: JSON.stringify(args),
    });
  }
  const fn = new AsyncFunction("args", "ctx", tool.code);
  const ctx: ToolContext = { fetch, fs: makeFs(cwd), term: (c) => runTerminal(cwd, c), cwd };
  const result = await Promise.race([
    fn(args, ctx),
    new Promise((_, rej) => setTimeout(() => rej(new Error("tool timed out after 30s")), 30000)),
  ]);
  if (result === undefined || result === null) return "";
  const text = typeof result === "string" ? result : JSON.stringify(result);
  // One cap for every tool, including MCP tools and ones the user wrote. Tools
  // that page themselves rarely reach it; run_terminal dumping a build log
  // does, and used to lose everything past the cut.
  return capOutput(text, tool.name);
}

/** OpenAI tools array for the request body. */
export function toOpenAITools(tools: Tool[]) {
  return tools.map((t) => ({
    type: "function" as const,
    function: { name: t.name, description: t.description, parameters: t.parameters },
  }));
}
