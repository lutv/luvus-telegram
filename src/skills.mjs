import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function parseSkillFrontmatter(content) {
  const match = String(content ?? "").match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) return { name: "", description: "" };

  const lines = match[1].split(/\r?\n/);
  let name = "";
  let description = "";

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const kv = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!kv) continue;
    const key = kv[1];
    let val = kv[2].trim();

    if (val === ">-" || val === ">" || val === "|-" || val === "|") {
      const collected = [];
      for (let j = i + 1; j < lines.length; j += 1) {
        if (/^[A-Za-z0-9_-]+:\s*/.test(lines[j])) break;
        if (lines[j].trim()) collected.push(lines[j].trim());
        i = j;
      }
      val = collected.join(" ");
    } else if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1);
    }

    if (key === "name") name = val;
    if (key === "description") description = val;
  }

  return { name, description };
}

function scanSkillsDir(dirPath, scope, byName) {
  if (!dirPath || !fs.existsSync(dirPath)) return;
  let dirents;
  try {
    dirents = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return;
  }

  for (const d of dirents) {
    if ((!d.isDirectory() && !d.isSymbolicLink()) || d.name.startsWith(".")) continue;
    const skillMd = path.join(dirPath, d.name, "SKILL.md");
    if (!fs.existsSync(skillMd)) continue;
    try {
      const raw = fs.readFileSync(skillMd, "utf8");
      const meta = parseSkillFrontmatter(raw);
      const skillName = (meta.name || d.name).trim();
      const desc = meta.description.replace(/\s+/g, " ").trim();
      const shortDesc = desc.length > 92 ? `${desc.slice(0, 91).trimEnd()}…` : desc;
      byName.set(skillName, {
        name: skillName,
        description: shortDesc,
        scope,
      });
    } catch {
      // Skip unreadable SKILL.md
    }
  }
}

/**
 * List Antigravity skills visible to `agy` (shared < global < workspace precedence).
 * @param {{ cwd?: string, homeDir?: string }} [options]
 * @returns {Array<{ name: string, description: string, scope: string }>}
 */
export function listAvailableSkills({ cwd = "", homeDir = os.homedir() } = {}) {
  const byName = new Map();
  scanSkillsDir(path.join(homeDir, ".agents", "skills"), "shared", byName);
  scanSkillsDir(path.join(homeDir, ".gemini", "config", "skills"), "global", byName);
  if (cwd) {
    scanSkillsDir(path.join(cwd, ".agents", "skills"), "workspace", byName);
  }
  return Array.from(byName.values()).sort((a, b) => a.name.localeCompare(b.name));
}
