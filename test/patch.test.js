"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const vm = require("vm");

const patch = require(path.join(__dirname, "..", "src", "patch.js"));

// Shaped like the minified Claude Code 2.1.301 bundle around both required anchors.
const SAMPLE =
	'class P{async processRequest($,J){if($.request.type==="rename_tab"){if(this.panelTab&&typeof $.request.title==="string")' +
	"this.panelTab.title=n3($.request.title),this.lastRenameTabFlags={a:1},this.applyTabIcon();" +
	'return{type:"rename_tab_response"}}}applyTabIcon(){if(!this.panelTab)return;this.icon="x"}}';

// Claude Code 2.1.353+ makes the title unique among the open tabs.
const SAMPLE_DISTINCT = SAMPLE.replace(
	'typeof $.request.title==="string")this.panelTab.title=n3($.request.title),this.lastRenameTabFlags={a:1},this.applyTabIcon();',
	'typeof $.request.title==="string"){let n=n3($.request.title);this.panelTab.title=this.distinctTabTitle?.(n)??n,' +
		"this.lastRenameTabFlags={a:1},this.applyTabIcon()}"
);

// Plus the request switch of Claude Code 2.1.312 that carries the optional rename anchor.
const SAMPLE_RENAME =
	SAMPLE +
	'class R{renamed=[];handle($){switch($.request.type){case"rename_session":return this.renameSession($.request.sessionId,$.request.title);' +
	'default:return null}}renameSession(i,t){this.renamed.push([i,t]);return"ok"}}';

const REQUIRED = ["__claudeCompanionTabTitle", "__claudeCompanionTabSeen"];
const ALL = [...REQUIRED, "__claudeCompanionSessionRenamed"];

test("applyUnits patches every anchor once and is idempotent", () => {
	const first = patch.applyUnits(SAMPLE_RENAME);
	assert.deepEqual(first.applied, ALL);
	assert.deepEqual(first.missing, []);
	assert.deepEqual(first.skipped, []);
	const second = patch.applyUnits(first.text);
	assert.deepEqual(second.applied, []);
	assert.deepEqual(second.present, ALL);
	assert.equal(second.text, first.text);
});

test("a missing optional anchor is skipped and never blocks the required ones", async () => {
	const res = patch.applyUnits(SAMPLE);
	assert.deepEqual(res.applied, REQUIRED);
	assert.deepEqual(res.missing, []);
	assert.deepEqual(res.skipped, ["__claudeCompanionSessionRenamed"]);
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-patch-"));
	const file = path.join(dir, "extension.js");
	fs.writeFileSync(file, SAMPLE);
	assert.equal((await patch.patchFile(file)).ok, true);
});

test("an older bundle patched with the two hooks gains the rename hook on the next check", () => {
	const old = patch.applyUnits(SAMPLE_RENAME, patch.UNITS.slice(0, 2)).text;
	const res = patch.applyUnits(old);
	assert.deepEqual(res.applied, ["__claudeCompanionSessionRenamed"]);
	assert.deepEqual(res.present, REQUIRED);
});

test("the rename hook sees every rename and Claude's own rename still runs", () => {
	const code = patch.applyUnits(SAMPLE_RENAME).text;
	const run = (globals) => {
		const ctx = vm.createContext(Object.assign({}, globals));
		ctx.globalThis = ctx;
		vm.runInContext(`${code}; var r = new R();`, ctx);
		ctx.result = vm.runInContext('r.handle({ request: { type: "rename_session", sessionId: "s1", title: "Mine" } })', ctx);
		return ctx;
	};
	const plain = run({});
	assert.equal(plain.result, "ok");
	assert.deepEqual(JSON.parse(JSON.stringify(plain.r.renamed)), [["s1", "Mine"]]);
	const seen = [];
	const hooked = run({ __claudeCompanionSessionRenamed: (id, title) => seen.push([id, title]) });
	assert.equal(hooked.result, "ok");
	assert.deepEqual(seen, [["s1", "Mine"]]);
	assert.deepEqual(JSON.parse(JSON.stringify(hooked.r.renamed)), [["s1", "Mine"]]);
});

test("anchors survive renamed minified locals", () => {
	const renamed = SAMPLE.replaceAll("n3(", "zQ(").replaceAll("$.request", "_a.request");
	const res = patch.applyUnits(renamed);
	assert.deepEqual(res.missing, []);
	assert.match(res.text, /this\.__ccTitle=zQ\(_a\.request\.title\)/);
});

test("a missing or ambiguous anchor is reported, never half-applied by patchFile", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-patch-"));
	const file = path.join(dir, "extension.js");
	const broken = SAMPLE.replace("applyTabIcon(){if(!this.panelTab)return;", "applyTabIcon(){");
	fs.writeFileSync(file, broken);
	const res = await patch.patchFile(file);
	assert.equal(res.ok, false);
	assert.deepEqual(res.missing, ["__claudeCompanionTabSeen"]);
	assert.equal(fs.readFileSync(file, "utf8"), broken);
	assert.equal(fs.existsSync(file + patch.BACKUP_SUFFIX), false);

	const twice = SAMPLE + SAMPLE;
	assert.deepEqual(patch.applyUnits(twice).missing, ["__claudeCompanionTabTitle", "__claudeCompanionTabSeen"]);
});

test("patchFile writes once, keeps the pristine backup and reports already patched", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-patch-"));
	const file = path.join(dir, "extension.js");
	fs.writeFileSync(file, SAMPLE);
	const first = await patch.patchFile(file);
	assert.equal(first.ok, true);
	assert.equal(first.changed, true);
	assert.equal(fs.readFileSync(file + patch.BACKUP_SUFFIX, "utf8"), SAMPLE);
	const second = await patch.patchFile(file);
	assert.deepEqual(second, { ok: true, changed: false });
});

test("patched code calls the companion hooks and falls back without them", () => {
	const code = patch.applyUnits(SAMPLE).text;
	const run = (globals) => {
		const ctx = vm.createContext(Object.assign({}, globals));
		ctx.globalThis = ctx;
		vm.runInContext(`${code}; var host = new P(); host.panelTab = { title: "" }; function n3(t) { return t; }`, ctx);
		vm.runInContext('host.processRequest({ request: { type: "rename_tab", title: "Fix parser" } })', ctx);
		return ctx;
	};
	const plain = run({});
	assert.equal(plain.host.panelTab.title, "Fix parser");
	assert.equal(plain.host.__ccTitle, "Fix parser");

	const seen = [];
	const hooked = run({
		__claudeCompanionTabTitle: (h, raw) => `[~] ${raw}`,
		__claudeCompanionTabSeen: (h) => seen.push(h)
	});
	assert.equal(hooked.host.panelTab.title, "[~] Fix parser");
	assert.equal(seen.length, 1);
});

test("the unique-title form of newer builds is patched and falls back to Claude's own title", () => {
	assert.notEqual(SAMPLE_DISTINCT, SAMPLE);
	const res = patch.applyUnits(SAMPLE_DISTINCT);
	assert.deepEqual(res.applied, REQUIRED);
	assert.deepEqual(res.missing, []);
	assert.deepEqual(patch.applyUnits(SAMPLE_DISTINCT + SAMPLE).missing, REQUIRED, "two forms at once are ambiguous");
	const run = (globals, distinct) => {
		const ctx = vm.createContext(Object.assign({ distinct }, globals));
		ctx.globalThis = ctx;
		vm.runInContext(
			`${res.text}; var host = new P(); host.panelTab = { title: "" }; host.distinctTabTitle = distinct; function n3(t) { return t; }`,
			ctx
		);
		vm.runInContext('host.processRequest({ request: { type: "rename_tab", title: "Fix parser" } })', ctx);
		return ctx.host;
	};
	const plain = run({}, (t) => `${t} `);
	assert.equal(plain.panelTab.title, "Fix parser ");
	assert.equal(plain.__ccTitle, "Fix parser", "the raw title stays without Claude's suffix");
	assert.equal(run({}, undefined).panelTab.title, "Fix parser");
	const hooked = run({ __claudeCompanionTabTitle: (_h, raw) => `[~] ${raw}` }, (t) => `${t} `);
	assert.equal(hooked.panelTab.title, "[~] Fix parser");
});

test("decorateTitle and stripMarker", () => {
	assert.equal(patch.decorateTitle("Fix parser", "working"), "[~] Fix parser");
	assert.equal(patch.decorateTitle("[~] Fix parser", "done"), "[V] Fix parser");
	assert.equal(patch.decorateTitle("[?] Fix parser", "idle"), "Fix parser");
	assert.equal(patch.decorateTitle("Fix parser", "error", false), "Fix parser");
	assert.equal(patch.stripMarker("[!] x"), "x");
	assert.equal(patch.stripMarker("[x] y"), "[x] y");
});

test("decorateTitle: mode always keeps the project name over the session title", () => {
	assert.equal(patch.decorateTitle("Fix parser", "done", true, "my-app", "always"), "[V] my-app");
	assert.equal(patch.decorateTitle("Claude Code", "", true, "my-app", "always"), "my-app");
	assert.equal(patch.decorateTitle("Fix parser", "done", true, "", "always"), "[V] Fix parser");
	assert.equal(patch.decorateTitle("Fix parser", "done", true, "my-app", "off"), "[V] Fix parser");
	assert.equal(patch.decorateTitle("Claude Code", "", true, "my-app", "off"), "Claude Code");
});

test("decorateTitle names an untitled tab after the project", () => {
	assert.equal(patch.decorateTitle("Claude Code", "", true, "my-app"), "my-app");
	assert.equal(patch.decorateTitle("Claude Code", "working", true, "my-app"), "[~] my-app");
	assert.equal(patch.decorateTitle("[V] Claude Code", "done", false, "my-app"), "my-app");
	assert.equal(patch.decorateTitle("Fix parser", "done", true, "my-app"), "[V] Fix parser");
	assert.equal(patch.decorateTitle("Claude Code", "working", true, ""), "[~] Claude Code");
	assert.equal(patch.decorateTitle("Claude Code", "working"), "[~] Claude Code");
});
