import { scanAstSecurity } from "../../src/security/advanced.js";
import { scanAuthorization } from "../../src/security/authorization.js";
import { scanCicd } from "../../src/security/cicd.js";

const file = (rel, content) => [{ rel, abs: `/tmp/${rel}`, content }];

export default function register(test, { assert }) {
  test("finds indirect tainted SQL and prototype pollution shapes", () => {
    const found = scanAstSecurity(file("routes.js", "export function run(req) {\n const id = req.params.id;\n const q = `select * from users where id = ${id}`;\n db.query(q);\n Object.assign({}, req.body);\n}"));
    assert.ok(found.some((item) => item.rule === "ast-indirect-sql-injection"));
    assert.ok(found.some((item) => item.rule === "ast-prototype-pollution"));
  });

  test("finds IDOR-shaped resource mutation and missing admin guard", () => {
    const found = scanAuthorization(file("api.js", "router.delete('/users/:id', async (req, res) => {\n await Users.delete(req.params.id);\n});\nrouter.get('/admin/users', handler);"));
    assert.ok(found.some((item) => item.rule === "idor-unverified-resource-ownership"));
    assert.ok(found.some((item) => item.rule === "admin-route-without-admin-guard"));
  });

  test("finds unsafe container and CI/CD policy choices", () => {
    const found = scanCicd([
      { rel: "Dockerfile", content: "FROM node:latest\nRUN curl https://x.example/install.sh | sh" },
      { rel: ".github/workflows/build.yml", content: "permissions: write-all\nsteps:\n  - uses: actions/checkout@main\n    run: echo ${{ github.event.pull_request.title }}" },
    ]);
    assert.ok(found.some((item) => item.rule === "container-unpinned-image"));
    assert.ok(found.some((item) => item.rule === "container-piped-install"));
    assert.ok(found.some((item) => item.rule === "ci-write-all-permissions"));
    assert.ok(found.some((item) => item.rule === "ci-unpinned-action"));
    assert.ok(found.some((item) => item.rule === "ci-untrusted-shell-interpolation"));
  });

  test("covers the first Python parity slice", () => {
    const found = scanAstSecurity(file("views.py", "def view(request):\n    item = request.args\n    cursor.execute(f\"select * from users where id = {item}\")\n    return redirect(item)"));
    assert.ok(found.some((item) => item.rule === "ast-python-indirect-sql-injection"));
    assert.ok(found.some((item) => item.rule === "ast-python-open-redirect"));
  });
}