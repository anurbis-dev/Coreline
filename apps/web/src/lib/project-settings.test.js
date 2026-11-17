import { test } from "node:test";
import assert from "node:assert/strict";
import { effectiveEnabled, nonMembers, sameRoles, switchState, typesPatch } from "./project-settings.js";

/** @param {Partial<import("./project-settings.js").SwitchableType> & { key: string }} x */
const type = (x) => ({ projectScoped: true, core: false, projectDefault: true, enabledOverride: null, ...x });

const shot = type({ key: "shot", enabled: true });
const episode = type({ key: "episode", projectDefault: false, enabled: false });
const sequence = type({ key: "sequence", enabledOverride: false, enabled: false });
const asset = type({ key: "asset", projectDefault: false, enabledOverride: true, enabled: true });
const task = type({ key: "task", core: true, enabled: true });
const person = type({ key: "person", projectScoped: false });

test("the switch state comes from the override, not the effective state", () => {
  assert.equal(switchState(shot), "default");
  assert.equal(switchState(episode), "default");
  assert.equal(switchState(sequence), "off");
  assert.equal(switchState(asset), "on");
  assert.equal(switchState(task), "on");
  assert.equal(switchState(person), "on");
});

test("the effective state follows the chosen switch or the type's default", () => {
  assert.equal(effectiveEnabled(shot, "default"), true);
  assert.equal(effectiveEnabled(episode, "default"), false);
  assert.equal(effectiveEnabled(episode, "on"), true);
  assert.equal(effectiveEnabled(shot, "off"), false);
  assert.equal(effectiveEnabled(task, "off"), true, "base types are always on");
  assert.equal(effectiveEnabled(person, "off"), true);
});

test("the patch carries only the switches that changed, null for the default", () => {
  const types = [shot, episode, sequence, asset, task, person];
  assert.deepEqual(typesPatch(types, { shot: "default", episode: "default", sequence: "off", asset: "on" }), {});
  assert.deepEqual(typesPatch(types, { shot: "off", episode: "on", sequence: "default", asset: "on" }), { shot: false, episode: true, sequence: null });
  assert.deepEqual(typesPatch(types, { task: "off", person: "off", shot: "on" }), { shot: true }, "base and studio-wide types are never switched");
  assert.deepEqual(typesPatch(types, {}), {});
});

test("users who are not members yet, active ones first, by name", () => {
  const users = [
    { id: 3, name: "Zoe", login: "zoe", active: true },
    { id: 1, name: "Ann", login: "ann", active: false },
    { id: 2, name: "Bob", login: "bob", active: true },
    { id: 4, name: "Ann", login: "ann2", active: true },
  ];
  const members = [{ user: { id: 2 }, roles: ["artist"] }];
  assert.deepEqual(
    nonMembers(users, members).map((u) => u.id),
    [4, 3, 1],
  );
  assert.deepEqual(nonMembers(users, users.map((u) => ({ user: { id: u.id }, roles: [] }))), []);
});

test("role lists compare as sets", () => {
  assert.equal(sameRoles(["artist", "lead"], ["lead", "artist"]), true);
  assert.equal(sameRoles(["artist", "artist"], ["artist"]), true);
  assert.equal(sameRoles(["artist"], ["lead"]), false);
  assert.equal(sameRoles([], ["lead"]), false);
  assert.equal(sameRoles([], []), true);
});
