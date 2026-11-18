import { test } from "node:test";
import assert from "node:assert/strict";
import { effectiveEnabled, fieldEffectiveEnabled, fieldSwitchState, fieldsPatch, nonMembers, sameRoles, switchState, switchableFields, typesPatch, usedFields } from "./project-settings.js";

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

/** @param {Partial<import("./project-settings.js").SwitchableField> & { key: string }} x */
const field = (x) => ({ projectDefault: true, alwaysOn: null, enabledOverride: null, enabled: true, ...x });
const code = field({ key: "code", alwaysOn: "display" });
const stereo = field({ key: "stereo" });
const rig = field({ key: "rig", projectDefault: false, enabled: false });
const lens = field({ key: "lens", enabledOverride: false, enabled: false });
const fps = field({ key: "fps", projectDefault: false, enabledOverride: true });
const id = { key: "id", alwaysOn: "builtin", projectDefault: true };
const withFields = {
  shot: { ...shot, fields: [id, code, stereo, rig, lens, fps] },
  episode: { ...episode, fields: [field({ key: "title" })] },
  task: { ...task, fields: [field({ key: "name", alwaysOn: "display" })] },
  person: { ...person, fields: [{ key: "name" }] },
};

test("a field's switch state comes from its override; always-used fields are on", () => {
  assert.deepEqual([code, stereo, rig, lens, fps, id].map(fieldSwitchState), ["on", "default", "default", "off", "on", "on"]);
  assert.equal(fieldSwitchState({ key: "name" }), "on", "fields of studio-wide types");
  assert.equal(fieldEffectiveEnabled(rig, "default"), false);
  assert.equal(fieldEffectiveEnabled(stereo, "default"), true);
  assert.equal(fieldEffectiveEnabled(rig, "on"), true);
  assert.equal(fieldEffectiveEnabled(stereo, "off"), false);
  assert.equal(fieldEffectiveEnabled(code, "off"), true, "always used");
  assert.equal(fieldEffectiveEnabled({ key: "name" }, "off"), true);
});

test("switchable fields: project-scoped types the project uses, without always-used fields", () => {
  const list = switchableFields(Object.values(withFields));
  assert.deepEqual(
    list.map((x) => [x.type.key, x.fields.map((f) => f.key)]),
    [["shot", ["stereo", "rig", "lens", "fps"]]],
    "episode is off in the project, task has only its display field, person is studio-wide",
  );
});

test("the field patch carries only changed switches, keyed type.field", () => {
  const types = Object.values(withFields);
  assert.deepEqual(fieldsPatch(types, { "shot.stereo": "default", "shot.lens": "off", "shot.fps": "on" }), {});
  assert.deepEqual(fieldsPatch(types, { "shot.stereo": "off", "shot.rig": "on", "shot.lens": "default", "shot.fps": "on" }), { "shot.stereo": false, "shot.rig": true, "shot.lens": null });
  assert.deepEqual(fieldsPatch(types, { "shot.code": "off", "shot.id": "off", "person.name": "off", "task.name": "off" }), {}, "always-used and studio-wide fields are never switched");
});

test("used fields leave out the ones switched off in the project", () => {
  assert.deepEqual(usedFields([code, stereo, rig, lens, fps, id]).map((f) => f.key), ["code", "stereo", "fps", "id"]);
  assert.deepEqual(usedFields([{ key: "name" }]).map((f) => f.key), ["name"], "no state without a project");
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
