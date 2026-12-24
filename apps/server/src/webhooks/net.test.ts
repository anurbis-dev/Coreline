import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { AllowListError, isPrivateAddress, NO_ALLOW_LIST, parseAllowList, urlProblem } from "./net.ts";
import { newSecret, openSecret, sealSecret, secretKey, signature } from "./secrets.ts";

test("private, local and special addresses are refused; public ones are not (ADR-0091)", () => {
  for (const a of [
    "127.0.0.1",
    "10.2.3.4",
    "172.16.0.1",
    "172.31.255.255",
    "192.168.1.20",
    "169.254.169.254",
    "100.64.0.1",
    "0.0.0.0",
    "224.0.0.1",
    "255.255.255.255",
    "198.18.0.1",
    "::1",
    "::",
    "fd00::1",
    "fe80::1",
    "ff02::1",
    "::ffff:127.0.0.1",
    "::ffff:10.0.0.1",
    "64:ff9b::a00:1",
    "2002:a00:1::",
    "::7f00:1",
    "::a9fe:a9fe",
    "::ffff:0:a9fe:a9fe",
    "not an address",
  ])
    assert.equal(isPrivateAddress(a), true, a);
  for (const a of ["8.8.8.8", "1.1.1.1", "172.32.0.1", "93.184.216.34", "2606:4700:4700::1111", "::ffff:8.8.8.8"]) assert.equal(isPrivateAddress(a), false, a);
});

test("the operator allowlist takes CIDRs, addresses and host names, and refuses anything else", () => {
  const allow = parseAllowList(" 192.168.1.0/24, 10.0.0.5 ,pipeline.studio.lan, fd00::/8 ");
  assert.equal(allow.empty, false);
  assert.equal(allow.address("192.168.1.77"), true);
  assert.equal(allow.address("192.168.2.1"), false);
  assert.equal(allow.address("10.0.0.5"), true);
  assert.equal(allow.address("10.0.0.6"), false);
  assert.equal(allow.address("fd12::1"), true);
  assert.equal(allow.host("Pipeline.Studio.lan"), true);
  assert.equal(allow.host("other.lan"), false);
  assert.equal(NO_ALLOW_LIST.empty, true);
  assert.throws(() => parseAllowList("10.0.0.0/40"), AllowListError);
  assert.throws(() => parseAllowList("http://x"), AllowListError);
  assert.throws(() => parseAllowList("pipeline.lan/24"), AllowListError);
  assert.throws(() => parseAllowList("192.168.1.0/"), AllowListError, "a slash without a number is not /0");
  assert.throws(() => parseAllowList("10.0.0.0/24/8"), AllowListError);
  assert.throws(() => parseAllowList("10.0.0.0/+8"), AllowListError);
});

test("hook URLs: https to public hosts; http, credentials and private targets only as the operator allows", () => {
  assert.equal(urlProblem("https://hooks.example.com/coreline?x=1", NO_ALLOW_LIST), null);
  assert.equal(urlProblem("https://93.184.216.34:8443/in", NO_ALLOW_LIST), null);
  assert.match(urlProblem("http://hooks.example.com/", NO_ALLOW_LIST)!, /https/);
  assert.match(urlProblem("ftp://hooks.example.com/", NO_ALLOW_LIST)!, /https/);
  assert.match(urlProblem("https://user:pw@hooks.example.com/", NO_ALLOW_LIST)!, /password/);
  assert.match(urlProblem("https://169.254.169.254/latest", NO_ALLOW_LIST)!, /private/);
  assert.match(urlProblem("https://[::1]/", NO_ALLOW_LIST)!, /private/);
  assert.match(urlProblem("https://localhost:3000/", NO_ALLOW_LIST)!, /this machine/);
  assert.match(urlProblem("https://api.localhost/", NO_ALLOW_LIST)!, /this machine/);
  assert.match(urlProblem("https://localhost.:3000/", NO_ALLOW_LIST)!, /this machine/);
  assert.match(urlProblem("https://api.localhost./", NO_ALLOW_LIST)!, /this machine/);
  assert.match(urlProblem("https://[::7f00:1]:8080/", NO_ALLOW_LIST)!, /private/);
  assert.match(urlProblem("not a url", NO_ALLOW_LIST)!, /valid/);
  assert.match(urlProblem(`https://x.example.com/${"a".repeat(2000)}`, NO_ALLOW_LIST)!, /2000/);
  const allow = parseAllowList("192.168.1.0/24,pipeline.lan");
  assert.equal(urlProblem("http://192.168.1.20:8080/hook", allow), null);
  assert.equal(urlProblem("http://pipeline.lan/hook", allow), null);
  assert.match(urlProblem("http://192.168.2.20/hook", allow)!, /http/);
  assert.match(urlProblem("https://192.168.2.20/hook", allow)!, /private/);
});

test("secrets are sealed under a key from SESSION_SECRET and unreadable under another", () => {
  const secret = newSecret();
  assert.match(secret, /^whsec_[A-Za-z0-9_-]{43}$/);
  const key = secretKey("one session secret");
  const sealed = sealSecret(key, secret);
  assert.equal(sealed.includes(Buffer.from(secret)), false);
  assert.equal(openSecret(key, sealed), secret);
  assert.equal(openSecret(secretKey("another session secret"), sealed), null);
  assert.equal(openSecret(key, Buffer.from("short")), null);
  const damaged = Buffer.from(sealed);
  damaged[damaged.length - 1]! ^= 1;
  assert.equal(openSecret(key, damaged), null);
  assert.throws(() => secretKey(""), /SESSION_SECRET/);
});

test("the signature header signs the timestamp and body with every secret given", () => {
  const body = '{"a":1}';
  const expected = (s: string) => createHmac("sha256", s).update(`1700000000.${body}`).digest("hex");
  assert.equal(signature(["whsec_a"], 1700000000, body), `t=1700000000,v1=${expected("whsec_a")}`);
  assert.equal(signature(["whsec_new", "whsec_old"], 1700000000, body), `t=1700000000,v1=${expected("whsec_new")},v1=${expected("whsec_old")}`);
});
