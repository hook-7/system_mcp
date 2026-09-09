import { createHash } from 'node:crypto';
import { readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { failure } from './task-queue.mjs';

function digest(buffer) { return `sha256:${createHash('sha256').update(buffer).digest('hex')}`; }
function parseFrontmatter(text, file) {
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
  if (!match) throw new Error(`Missing YAML front matter in ${file}`);
  const entries = {};
  for (const line of match[1].split(/\r?\n/)) {
    const separator = line.indexOf(':');
    if (separator < 1) continue;
    entries[line.slice(0, separator).trim()] = line.slice(separator + 1).trim();
  }
  if (!entries.name || !entries.description) throw new Error(`Skill front matter must include name and description: ${file}`);
  return entries;
}
function mime(file) {
  if (/\.md$/i.test(file)) return 'text/markdown';
  if (/\.json$/i.test(file)) return 'application/json';
  return 'text/plain';
}
async function filesUnder(root) {
  const output = [];
  async function visit(dir) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await visit(full);
      else if (entry.isFile()) output.push(full);
    }
  }
  await visit(root);
  return output.sort();
}

export class SkillRegistry {
  constructor({ root, authority = 'windows-computer-control' }) { this.root = root; this.authority = authority; this.skills = []; this.resources = new Map(); }
  async load() {
    this.skills = []; this.resources.clear();
    for (const entry of await readdir(this.root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const directory = path.join(this.root, entry.name);
      const skillFile = path.join(directory, 'SKILL.md');
      let text;
      try { text = await readFile(skillFile, 'utf8'); } catch { continue; }
      const frontmatter = parseFrontmatter(text, skillFile);
      const resources = [];
      for (const file of await filesUnder(directory)) {
        const info = await stat(file);
        if (info.size > 2 * 1024 * 1024) continue;
        const relative = path.relative(directory, file).replaceAll('\\', '/');
        const data = await readFile(file);
        const uri = `skill://${this.authority}/${encodeURIComponent(frontmatter.name)}/${relative.split('/').map(encodeURIComponent).join('/')}`;
        const resource = { uri, digest: digest(data), mimeType: mime(file), summary: relative === 'SKILL.md' ? frontmatter.description : `Bundled resource: ${relative}` };
        resources.push(resource); this.resources.set(uri, { ...resource, file, text: data.toString('utf8') });
      }
      const main = resources.find(resource => resource.uri.endsWith('/SKILL.md'));
      if (!main) continue;
      this.skills.push({ uri: main.uri, frontmatter, summary: frontmatter.description, digest: main.digest, resources });
    }
    this.skills.sort((a, b) => a.frontmatter.name.localeCompare(b.frontmatter.name));
    return this;
  }
  list(cursor) {
    const offset = cursor ? Number(cursor) : 0;
    if (!Number.isInteger(offset) || offset < 0) throw failure('INVALID_CURSOR');
    const size = 50;
    return { skills: this.skills.slice(offset, offset + size), nextCursor: offset + size < this.skills.length ? String(offset + size) : undefined };
  }
  get(uri) { const skill = this.skills.find(item => item.uri === uri); if (!skill) throw failure('UNKNOWN_SKILL'); return { skill }; }
  read(uri) { const resource = this.resources.get(uri); if (!resource) throw failure('UNKNOWN_RESOURCE'); return { contents: [{ uri, mimeType: resource.mimeType, text: resource.text }] }; }
}