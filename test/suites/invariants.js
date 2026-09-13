import { checkInvariants } from "../../src/security/invariants.js";

export default function register(test, { assert }) {
  test("flags an unguarded write route as a policy violation", () => {
    const findings = checkInvariants([{ rel: "routes.js", content: "app.delete('/users/:id', async (req, res) => remove(req.params.id));" }]);
    assert.equal(findings.length, 1);
    assert.equal(findings[0].category, "authz");
    assert.equal(findings[0].rule, "invariant-write-route-auth");
  });

  test("does not flag visibly guarded routes or argument-vector process execution", () => {
    const findings = checkInvariants([{ rel: "routes.js", content: "app.delete('/users/:id', requireAuth, handler);\nexecFile('git', ['status']);" }]);
    assert.deepEqual(findings, []);
  });
}