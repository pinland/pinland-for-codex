import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import test from "node:test";

const pluginRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const hooksConfig = JSON.parse(readFileSync(path.join(pluginRoot, "hooks/hooks.json"), "utf8"));
const mcpConfig = JSON.parse(readFileSync(path.join(pluginRoot, ".mcp.json"), "utf8"));

function makeCachedPlugin(root, marker) {
  mkdirSync(path.join(root, "scripts"), { recursive: true });
  mkdirSync(path.join(root, "mcp"), { recursive: true });
  writeFileSync(
    path.join(root, "scripts/pinland-hook.zsh"),
    `#!/bin/zsh\n/usr/bin/printf '%s\\n%s\\n%s\\n' \"$PLUGIN_ROOT\" \"$1\" '${marker}' > \"$PINLAND_TEST_CAPTURE\"\n`
  );
  writeFileSync(
    path.join(root, "scripts/launch-pinland-mcp"),
    `#!/bin/zsh\n/usr/bin/printf '%s\\n%s\\n%s\\n' \"$PLUGIN_ROOT\" \"$1\" '${marker}' > \"$PINLAND_TEST_CAPTURE\"\n`
  );
  chmodSync(path.join(root, "scripts/launch-pinland-mcp"), 0o755);
  writeFileSync(path.join(root, "mcp/pins-sync-server.mjs"), "// fixture\n");
}

function makeUpgradeFixture() {
  const home = mkdtempSync(path.join(tmpdir(), "pinland-plugin-paths-"));
  const codexHome = path.join(home, ".codex");
  const versionParent = path.join(
    codexHome,
    "plugins/cache/personal/pinland-for-codex"
  );
  const oldRoot = path.join(versionParent, "0.1.0+codex.old");
  const currentRoot = path.join(versionParent, "0.1.0+codex.current");
  makeCachedPlugin(oldRoot, "old");
  makeCachedPlugin(currentRoot, "current");
  utimesSync(oldRoot, new Date(1_000), new Date(1_000));
  utimesSync(currentRoot, new Date(2_000), new Date(2_000));
  return { codexHome, currentRoot, oldRoot, home };
}

test("every hook resolves the newest sibling cache before launching", () => {
  const { codexHome, currentRoot, oldRoot, home } = makeUpgradeFixture();
  const capture = path.join(home, "hook-capture");
  const commands = Object.values(hooksConfig.hooks).flatMap((groups) =>
    groups.flatMap((group) => group.hooks.map((hook) => hook.command))
  );

  assert.equal(commands.length, 7);
  for (const command of commands) {
    const result = spawnSync("/bin/zsh", ["-c", command], {
      env: {
        ...process.env,
        CODEX_HOME: codexHome,
        PINLAND_TEST_CAPTURE: capture,
        PLUGIN_ROOT: oldRoot
      }
    });
    assert.equal(result.status, 0, result.stderr.toString());
    const [resolvedRoot, mode, marker] = readFileSync(capture, "utf8").trim().split("\n");
    assert.equal(resolvedRoot, currentRoot);
    assert.match(mode, /^(lifecycle|manual-pin)$/);
    assert.equal(marker, "current");
  }
});

test("MCP launcher survives an old cached cwd and root", () => {
  const { codexHome, currentRoot, oldRoot, home } = makeUpgradeFixture();
  const capture = path.join(home, "mcp-capture");
  assert.deepEqual(Object.keys(mcpConfig.mcpServers), ["pinland"]);
  const server = mcpConfig.mcpServers.pinland;

  assert.equal(server.command, "/bin/zsh");
  assert.equal(Object.hasOwn(server, "cwd"), false);
  const result = spawnSync(server.command, server.args, {
    env: {
      ...process.env,
      CODEX_HOME: codexHome,
      PINLAND_TEST_CAPTURE: capture,
      PLUGIN_ROOT: oldRoot
    }
  });
  assert.equal(result.status, 0, result.stderr.toString());
  const [resolvedRoot, serverPath, marker] = readFileSync(capture, "utf8").trim().split("\n");
  assert.equal(resolvedRoot, currentRoot);
  assert.equal(serverPath, path.join(currentRoot, "mcp/pins-sync-server.mjs"));
  assert.equal(marker, "current");
});

test("MCP accepts the host-provided Codex Desktop task-messaging pipe", () => {
  const server = mcpConfig.mcpServers.pinland;
  assert.equal(server.env_vars.includes("CODEX_APP_TOOLS_PIPE_PATH"), true);
});

function launcherFixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), "pinland-node-launch-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, "checkout");
  const cwd = path.join(workspace, "subdirectory");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(path.join(workspace, ".git"));
  const program = path.join(root, "server fixture.mjs");
  writeFileSync(program, `import { readFileSync } from "node:fs";
console.log(JSON.stringify({
  runtime: process.env.PINLAND_TEST_RUNTIME,
  args: process.argv.slice(2),
  input: readFileSync(0, "utf8")
}));`);
  function launcher(env) {
    return spawnSync(path.join(pluginRoot, "scripts/launch-pinland-mcp"), [program, "--example", "two words"], {
      cwd,
      input: "original stdin",
      encoding: "utf8",
      timeout: 5_000,
      env: { HOME: root, XDG_CACHE_HOME: path.join(root, "cache"), PINLAND_TEST_NODE_BINARY: process.execPath, ...env }
    });
  }
  function runtime(directory, name) {
    mkdirSync(directory, { recursive: true });
    const executable = path.join(directory, "node");
    writeFileSync(executable, `#!/bin/sh\nexport PINLAND_TEST_RUNTIME=${name}\nexec "$PINLAND_TEST_NODE_BINARY" "$@"\n`, { mode: 0o700 });
    return executable;
  }
  return { root, workspace, cwd, launcher, runtime };
}

test("launcher prefers a compatible host-provided runtime and passes arguments and stdin through", t => {
  const { root, launcher, runtime } = launcherFixture(t);
  const hostNode = runtime(path.join(root, "changed host layout"), "host");
  const pathNode = runtime(path.join(root, "system node"), "path");
  const result = launcher({ CODEX_MCP_NODE_PATH: hostNode, PATH: path.dirname(pathNode) });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { runtime: "host", args: ["--example", "two words"], input: "original stdin" });
});

test("launcher continues through PATH after moved host paths and an incompatible Node", t => {
  const { root, launcher, runtime } = launcherFixture(t);
  const oldDirectory = path.join(root, "old runtime");
  mkdirSync(oldDirectory);
  writeFileSync(path.join(oldDirectory, "node"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
  const pathNode = runtime(path.join(root, "current runtime"), "path");
  const result = launcher({
    CODEX_MCP_NODE_PATH: path.join(root, "removed", "node"),
    CODEX_ELECTRON_RESOURCES_PATH: path.join(root, "old bundle"),
    PATH: [oldDirectory, path.dirname(pathNode)].join(path.delimiter)
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { runtime: "path", args: ["--example", "two words"], input: "original stdin" });
});

test("PATH fallback skips relative and checkout-local runtimes, including symlink targets", t => {
  const { root, workspace, cwd, launcher, runtime } = launcherFixture(t);
  const trace = path.join(root, "unsafe-runtime-invoked");
  const projectNode = path.join(workspace, "node");
  writeFileSync(projectNode, '#!/bin/sh\n: > "$PINLAND_TEST_TRACE"\nexit 1\n', { mode: 0o700 });
  symlinkSync(projectNode, path.join(cwd, "node"));
  const linkedDirectory = path.join(root, "linked runtime");
  mkdirSync(linkedDirectory);
  symlinkSync(projectNode, path.join(linkedDirectory, "node"));
  const pathNode = runtime(path.join(root, "trusted runtime"), "path");
  const result = launcher({
    PATH: [".", workspace, linkedDirectory, path.dirname(pathNode)].join(path.delimiter),
    PINLAND_TEST_TRACE: trace
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).runtime, "path");
  assert.equal(existsSync(trace), false);
});
