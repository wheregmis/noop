import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { $ } from "bun";
import { diskAlertDue, staleDerivedData, staleScratchEntries, staleScratchOutput } from "../src/resources";

const plist = (date: string) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>LastAccessedDate</key><date>${date}</date>
<key>WorkspacePath</key><string>/x/App.xcworkspace</string></dict></plist>`;

test.skipIf(process.platform !== "darwin")("staleDerivedData picks idle and orphaned project folders only", async () => {
  const root = mkdtempSync(join(tmpdir(), "dd-"));
  const now = Date.parse("2026-11-06T00:00:00Z");
  const mk = (name: string, date?: string) => {
    mkdirSync(join(root, name));
    if (date) writeFileSync(join(root, name, "info.plist"), plist(date));
  };
  mk("App-active", "2026-11-05T00:00:00Z");
  mk("App-idle", "2026-10-20T00:00:00Z");
  mk("App-orphan");
  utimesSync(join(root, "App-orphan"), new Date(now - 3 * 86400e3), new Date(now - 3 * 86400e3));
  for (const shared of ["ModuleCache.noindex", "SDKExplicitPrecompiledModules", "Files-abc"]) mk(shared);
  try {
    const got = (await staleDerivedData(root, 7, now)).map((p) => p.slice(root.length + 1)).sort();
    expect(got).toEqual(["App-idle", "App-orphan"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("staleScratchOutput lists only ignored directories of idle git checkouts", async () => {
  const root = mkdtempSync(join(tmpdir(), "scratch-"));
  const old = new Date(Date.now() - 3 * 86400e3);
  const mk = async (name: string, idle: boolean) => {
    const d = join(root, name);
    mkdirSync(join(d, "node_modules/x"), { recursive: true });
    mkdirSync(join(d, "src"));
    writeFileSync(join(d, ".gitignore"), "node_modules/\n.env\n");
    for (const f of ["node_modules/x/a.js", "src/untracked.ts", ".env"]) writeFileSync(join(d, f), "x");
    await $`git -C ${d} init -q`.quiet();
    await $`git -C ${d} add .gitignore`.quiet();
    if (idle) for (const f of [d, join(d, ".git/index"), join(d, ".git/HEAD")]) utimesSync(f, old, old);
  };
  await mk("idle", true);
  await mk("active", false);
  mkdirSync(join(root, "plain/node_modules"), { recursive: true }); // not a checkout: left alone
  try {
    expect(await staleScratchOutput(root, 1)).toEqual([join(root, "idle", "node_modules/")]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("staleScratchEntries keeps anything recent or holding unpushed work", async () => {
  const root = mkdtempSync(join(tmpdir(), "scratch-"));
  const src = mkdtempSync(join(tmpdir(), "scratch-src-"));
  const old = new Date(Date.now() - 9 * 86400e3);
  const age = (d: string) => { for (const f of [join(d, ".git/index"), join(d, ".git/HEAD"), join(d, ".git/logs/HEAD"), d]) utimesSync(f, old, old); };
  const commit = (d: string) => $`git -C ${d} -c user.name=t -c user.email=t@t commit -q --allow-empty -m x`.quiet();
  await $`git -C ${src} init -q`.quiet();
  await commit(src);
  for (const n of ["landed", "unpushed", "dirty", "base", "recent"]) await $`git clone -q ${src} ${join(root, n)}`.quiet();
  await commit(join(root, "unpushed"));
  writeFileSync(join(root, "dirty", "wip.txt"), "x");
  await $`git -C ${join(root, "base")} worktree add -q --detach ${join(root, "linked")}`.quiet();
  for (const n of ["landed", "unpushed", "dirty", "base"]) age(join(root, n));
  for (const f of ["base/.git/worktrees/linked/index", "base/.git/worktrees/linked/HEAD", "base/.git/worktrees/linked/logs/HEAD", "linked"])
    utimesSync(join(root, f), old, old);
  mkdirSync(join(root, "old-shots"));
  utimesSync(join(root, "old-shots"), old, old);
  writeFileSync(join(root, "new.log"), "x");
  try {
    const got = (await staleScratchEntries(root, 7)).map((p) => p.slice(root.length + 1)).sort();
    expect(got).toEqual(["landed", "linked", "old-shots"]);
  } finally { rmSync(root, { recursive: true, force: true }); rmSync(src, { recursive: true, force: true }); }
});

test("diskAlertDue alerts once, then only after 6h or another 5GB drop", () => {
  const at = 1_800_000_000_000;
  expect(diskAlertDue({ at: 0, freeGB: Infinity }, at, 51)).toBe(true); // never alerted
  expect(diskAlertDue({ at, freeGB: 51 }, at + 30 * 60_000, 51)).toBe(false); // the 30-min re-alert loop
  expect(diskAlertDue({ at, freeGB: 51 }, at + 5.9 * 3600_000, 50)).toBe(false);
  expect(diskAlertDue({ at, freeGB: 51 }, at + 30 * 60_000, 46)).toBe(true); // worse by 5GB
  expect(diskAlertDue({ at, freeGB: 51 }, at + 6 * 3600_000, 51)).toBe(true); // reminder after 6h
});
