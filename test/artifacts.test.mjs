import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { extractOutboundFiles, isSensitivePath } from "../src/artifacts.mjs";

test("isSensitivePath blocks .env, private keys, state.json, and secret dirs", () => {
  assert.equal(isSensitivePath("/tmp/project/.env"), true);
  assert.equal(isSensitivePath("/tmp/project/.env.local"), true);
  assert.equal(isSensitivePath("/tmp/project/.env.example"), false);
  assert.equal(isSensitivePath("/home/dev/.ssh/id_rsa"), true);
  assert.equal(isSensitivePath("/tmp/my-secret.pem"), true);
  assert.equal(isSensitivePath("/home/dev/.config/luvus-tg-bridge/state.json"), true);
  assert.equal(isSensitivePath("/tmp/project/report.pdf"), false);
});

test("extractOutboundFiles strips [[send_file:]] directives and collects valid files", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "luvus-art-dir-"));
  const mdDoc = path.join(tmpDir, "notes.md");
  const envFile = path.join(tmpDir, ".env");
  fs.writeFileSync(mdDoc, "# Summary\nOK\n", "utf8");
  fs.writeFileSync(envFile, "SECRET=123\n", "utf8");

  const reply = [
    "Selesai bro, ini catatannya.",
    "[[send_file: notes.md]]",
    `[[send_file: ${envFile}]]`,
    "[[send_file: /tmp/does-not-exist-99999.pdf]]",
  ].join("\n");

  const { cleanedText, files } = extractOutboundFiles(reply, {
    cwd: tmpDir,
    autoPushLinks: false,
  });

  assert.equal(cleanedText, "Selesai bro, ini catatannya.");
  assert.deepEqual(files, [mdDoc]);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("extractOutboundFiles auto-pushes fresh artifacts only, skipping stale files and source code", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "luvus-art-links-"));
  const now = Date.now();

  const freshPdf = path.join(tmpDir, "invoice.pdf");
  const freshHtml = path.join(tmpDir, "preview.html");
  const stalePdf = path.join(tmpDir, "old.pdf");
  const sourceJs = path.join(tmpDir, "app.mjs");

  for (const f of [freshPdf, freshHtml, stalePdf, sourceJs]) {
    fs.writeFileSync(f, "dummy content\n", "utf8");
  }
  // Make stalePdf older than 10 minutes
  const staleSec = (now - 20 * 60 * 1000) / 1000;
  fs.utimesSync(stalePdf, staleSec, staleSec);

  const reply = [
    `Lihat [invoice](file://${freshPdf}), [preview](file://${freshHtml}#L1-L5),`,
    `[old](file://${stalePdf}), dan kode [app.mjs](file://${sourceJs}).`,
  ].join("\n");

  const { files } = extractOutboundFiles(reply, {
    cwd: tmpDir,
    nowMs: now,
    maxAgeMs: 10 * 60 * 1000,
    autoPushLinks: true,
  });

  assert.deepEqual(files, [freshPdf, freshHtml]);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("extractOutboundFiles deduplicates and enforces maxFiles cap", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "luvus-art-cap-"));
  const f1 = path.join(tmpDir, "a.png");
  const f2 = path.join(tmpDir, "b.png");
  const f3 = path.join(tmpDir, "c.png");
  const f4 = path.join(tmpDir, "d.png");
  for (const f of [f1, f2, f3, f4]) {
    fs.writeFileSync(f, "png", "utf8");
  }

  const reply = [
    `[[send_file: ${f1}]]`,
    `[dup](file://${f1}) [b](file://${f2}) [c](file://${f3}) [d](file://${f4})`,
  ].join("\n");

  const { files } = extractOutboundFiles(reply, { cwd: tmpDir, maxFiles: 3 });
  assert.deepEqual(files, [f1, f2, f3]);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});
