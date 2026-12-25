import { test } from "node:test";
import assert from "node:assert/strict";
import { embedSource, embedTemplateProblem, embedTokens, embedUsesRecord, embedUsesSelection, fillEmbedUrl, hostAllowed, isEmbedHost, isEmbedHostList, normalizeEmbedHost } from "./embed.ts";

test("allow-list entries: hosts, ports and subdomain wildcards (ADR-0103 slice 4)", () => {
  for (const ok of ["grafana.example.com", "wiki.example.com:8443", "*.example.com", "localhost", "10.0.0.5"]) assert.ok(isEmbedHost(ok), ok);
  for (const bad of ["", "https://a.com", "a.com/x", "*.com", "*.a.com:8443", "A.com", "a..com", "-a.com", "a.com:0", "a.com:70000", "*", 5])
    assert.ok(!isEmbedHost(bad), String(bad));
  assert.ok(isEmbedHostList(["a.com", "b.com"]));
  assert.ok(!isEmbedHostList(["a.com", "a.com"]));
  assert.equal(normalizeEmbedHost(" https://Grafana.Example.com/d/abc "), "grafana.example.com");
  assert.equal(normalizeEmbedHost("wiki.example.com:443"), "wiki.example.com");
  assert.equal(normalizeEmbedHost("http://a.com"), null);
  assert.equal(embedSource("*.example.com"), "https://*.example.com");
});

test("an address is allowed by an exact host and port, or a subdomain of a wildcard; https only", () => {
  const hosts = ["grafana.example.com", "wiki.example.com:8443", "*.studio.io"];
  assert.ok(hostAllowed("https://grafana.example.com/d/1?x=2", hosts));
  assert.ok(hostAllowed("https://GRAFANA.example.com/", hosts));
  assert.ok(!hostAllowed("https://grafana.example.com:8443/", hosts));
  assert.ok(hostAllowed("https://wiki.example.com:8443/p", hosts));
  assert.ok(!hostAllowed("https://wiki.example.com/p", hosts));
  assert.ok(hostAllowed("https://a.b.studio.io/", hosts));
  assert.ok(!hostAllowed("https://studio.io/", hosts));
  assert.ok(!hostAllowed("https://evilstudio.io/", hosts));
  assert.ok(!hostAllowed("http://grafana.example.com/", hosts));
  assert.ok(!hostAllowed("https://user:pw@grafana.example.com/", hosts));
  assert.ok(!hostAllowed("not a url", hosts));
});

test("an address template: https, known tokens, and only after the host", () => {
  assert.equal(embedTemplateProblem("https://g.example.com/d/1?shot={record.id}&p={project.id}"), null);
  assert.equal(embedTemplateProblem("https://g.example.com/{selection.code}"), null);
  assert.match(String(embedTemplateProblem("http://g.example.com/")), /https/);
  assert.match(String(embedTemplateProblem("https://{record.code}.example.com/")), /follow the host/);
  assert.match(String(embedTemplateProblem("https://g.example.com{record.id}")), /follow the host/);
  assert.match(String(embedTemplateProblem("https://g.example.com/{shot.id}")), /unknown token/);
  assert.match(String(embedTemplateProblem("https://g.example.com/{record.id")), /unknown token/);
  assert.match(String(embedTemplateProblem("https://g.example.com/{project.name}")), /project token/);
  assert.match(String(embedTemplateProblem("https://u:p@g.example.com/")), /user name/);
  assert.match(String(embedTemplateProblem("https://g.example.com/a b")), /spaces/);
  assert.match(String(embedTemplateProblem("")), /required/);
  assert.match(String(embedTemplateProblem(`https://g.example.com/${"x".repeat(2000)}`)), /at most/);
  assert.deepEqual(embedTokens("https://a.com/{record.id}/{record.id}/{selection.code}"), [
    { scope: "record", key: "id" },
    { scope: "selection", key: "code" },
  ]);
  assert.ok(embedUsesRecord("https://a.com/{record.code}"));
  assert.ok(!embedUsesRecord("https://a.com/{selection.id}"));
  assert.ok(embedUsesSelection("https://a.com/{selection.id}"));
});

test("an address is filled from the page, URL-encoded; a missing value is named", () => {
  const t = "https://a.com/s/{record.code}?id={record.id}&t={record.type}&p={project.id}&sel={selection.id}&seq={selection.sequence}";
  const r = fillEmbedUrl(t, { record: { type: "shot", id: 4, fields: { code: "SH 010/a&b" } }, project: 7, selection: { type: "task", id: 9, fields: { sequence: { type: "sequence", id: 3, name: "SQ1" } } } });
  assert.deepEqual(r, { ok: true, url: "https://a.com/s/SH%20010%2Fa%26b?id=4&t=shot&p=7&sel=9&seq=SQ1" });
  assert.deepEqual(fillEmbedUrl("https://a.com/{record.code}", { record: { type: "shot", id: 4, fields: {} } }), { ok: false, missing: { scope: "record", key: "code" } });
  assert.deepEqual(fillEmbedUrl("https://a.com/{project.id}", { project: null }), { ok: false, missing: { scope: "project", key: "id" } });
  assert.deepEqual(fillEmbedUrl("https://a.com/{record.tags}", { record: { type: "shot", id: 1, fields: { tags: ["a", "b c"] } } }), { ok: true, url: "https://a.com/a%2Cb%20c" });
});
