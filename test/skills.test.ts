import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { parse } from "yaml";
import { describe, expect, it } from "vitest";

const root = path.resolve(import.meta.dirname, "..");
const skills = path.join(root, "skills");

function frontmatter(file: string): Record<string, unknown> {
  const text = readFileSync(file, "utf8");
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
  if (!match) throw new Error(`${file} has no frontmatter`);
  const data: unknown = parse(match[1]!);
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    throw new Error(`${file}'s frontmatter is not a mapping`);
  }
  return data as Record<string, unknown>;
}

describe("RFC-0003 package, SKILL.md, hooks, and workbench contracts", () => {
  for (const name of readdirSync(skills)) {
    it(`skill ${name} has valid frontmatter and dated version`, () => {
      const meta = frontmatter(path.join(skills, name, "SKILL.md"));
      expect(meta.name).toBe(name);
      expect(meta.name).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
      expect(typeof meta.description).toBe("string");
      expect((meta.description as string).length).toBeGreaterThan(0);
      expect((meta.description as string).length).toBeLessThanOrEqual(1024);
      expect(String(meta.version)).toMatch(/^\d{4}\.\d{2}\.\d{2}\.\d+$/);
    });
  }

  it("package.json follows RFC-0003 (ESM, npm fields only, all asset dirs listed)", () => {
    const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
    expect(pkg.type).toBe("module");
    expect(pkg.penguin).toBeUndefined();
    expect(pkg.main).toBeUndefined();
    expect(pkg.files).toEqual(expect.arrayContaining(["icon.svg", "skills", "hooks", "workbenches", "ifaces.json", "LICENSE"]));
    expect(pkg.keywords.length).toBeLessThanOrEqual(5);
    expect(pkg.description.length).toBeLessThanOrEqual(1000);
  });

  it("ifaces.json declares reachable cards, skills, hooks, and workbenches matching disk", () => {
    const table = JSON.parse(readFileSync(path.join(root, "ifaces.json"), "utf8"));
    const mod = table.modules.MetaHarnessRsiToolkitPlugin;
    expect(mod).toBeDefined();
    const c = mod.contributes;
    expect(c["PluginLibraryModule.cards"]).toHaveLength(1);
    expect(c["PluginLibraryModule.skills"]).toHaveLength(1);
    expect(c["PluginLibraryModule.hooks"]).toHaveLength(1);
    expect(c["PluginLibraryModule.workbenches"]).toHaveLength(1);

    const hook = c["PluginLibraryModule.hooks"][0];
    expect(String(hook.version)).toMatch(/^\d{4}\.\d{2}\.\d{2}\.\d+$/);
    expect(existsSync(path.join(root, hook.path, hook.pre_tool_use[0].command))).toBe(true);
    // PenguinHarness generates hooks.json automatically from ifaces.json during install;
    // shipping a static hooks/hooks.json causes a write collision on install.
    expect(existsSync(path.join(root, hook.path, "hooks.json"))).toBe(false);

    const wb = c["PluginLibraryModule.workbenches"][0];
    const wbRoot = path.join(root, wb.path);
    expect(existsSync(path.join(wbRoot, "index.ts"))).toBe(true);
    const wbPkg = JSON.parse(readFileSync(path.join(wbRoot, "package.json"), "utf8"));
    expect(String(wbPkg.penguin.version)).toMatch(/^\d{4}\.\d{2}\.\d{2}\.\d+$/);
    expect(existsSync(path.join(wbRoot, wbPkg.penguin.appCenter.icon))).toBe(true);
    const iframeSrc = wbPkg.penguin.modules[0].contributes["WebModule.sessionTabs"][0].renderer.iframe.src;
    expect(iframeSrc.startsWith("ui/")).toBe(true);
    expect(existsSync(path.join(wbRoot, iframeSrc))).toBe(true);
  });

  it("all shipped text files use LF line endings and no pre-0.2.19 benchmarks/ path", () => {
    const dirs = ["skills", "hooks", "workbenches", "src"];
    function walk(dir: string) {
      for (const entry of readdirSync(dir)) {
        const full = path.join(dir, entry);
        const st = statSync(full);
        if (st.isDirectory()) walk(full);
        else if (/\.(md|mjs|ts|json|svg|html)$/.test(entry)) {
          const text = readFileSync(full, "utf8");
          expect(text.includes("\r\n"), `${full} has CRLF`).toBe(false);
          if (entry.endsWith(".md")) {
            expect(text.includes("PROJECT_DIR/benchmarks/"), `${full} has stale pre-0.2.19 benchmark path`).toBe(false);
          }
        }
      }
    }
    for (const d of dirs) walk(path.join(root, d));
  });

  it("explorer UI uses relative ../api and ../sdk/workbench.js endpoints without hardcoded hosts", () => {
    const html = readFileSync(path.join(root, "workbenches/meta-harness-explorer/ui/index.html"), "utf8");
    expect(html).toContain('const API = "../api"');
    expect(html).toContain('const SDK_URL = "../sdk/workbench.js"');
    expect(html).not.toMatch(/http:\/\/localhost|http:\/\/127\.0\.0\.1/);
  });
});
