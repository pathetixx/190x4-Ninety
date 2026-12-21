import test from "node:test";
import assert from "node:assert/strict";
import { requestPortablePassword } from "/lib/portable-password.js";

function mount() {
  const fields = [];
  const nodes = {};
  globalThis.document = {
    body: { append() {} },
    createElement(tag) {
      const node = Object.assign(new EventTarget(), {
        setAttribute() {}, append() {}, focus() {}, close() {}, remove() {}, showModal() {},
        setCustomValidity(text) { this.error = text; }, reportValidity() {},
      });
      if (tag === "input") fields.push(node);
      nodes[tag] = node;
      return node;
    },
  };
  return { fields, nodes };
}

test("unlock masks the password and clears it on cancellation", async () => {
  const { fields, nodes } = mount();
  const result = requestPortablePassword();
  assert.deepEqual(fields.map(f => f.type), ["password"]);
  fields[0].value = "fixture";
  nodes.dialog.dispatchEvent(new Event("cancel"));
  assert.equal(await result, null);
  assert.equal(fields[0].value, "");
});

test("setting a password requires matching masked inputs", async () => {
  const { fields, nodes } = mount();
  const result = requestPortablePassword({ creating: true });
  assert.deepEqual(fields.map(f => f.type), ["password", "password"]);
  fields[0].value = "fixture";
  fields[1].value = "mismatch";
  nodes.form.dispatchEvent(new Event("submit"));
  assert.ok(fields[1].error);
  fields[1].value = fields[0].value;
  nodes.form.dispatchEvent(new Event("input"));
  nodes.form.dispatchEvent(new Event("submit"));
  assert.equal(await result, "fixture");
  assert.ok(fields.every(f => !f.value));
});
