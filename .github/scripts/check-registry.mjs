#!/usr/bin/env node
// Checks every Function Registry template the way `neon functions new` reads it.
//
// For each template in registry/registry.json:
//   - its folder, `template.json` id, and registry entry agree, and no template folder is unlisted
//   - `registry.json` and `template.json` match the schemas in registry/schemas/
//   - every module it names exists (for a python314 template, every file in `files`), and every
//     `<module>.neon.ts` sits next to a module it ships
//   - `neon functions new <id> --all-operations` scaffolds it into an empty project, which also
//     reads each `<module>.neon.ts` and validates `template.json` against the schema neon.com
//     serves, as every CLI does
//   - the `neon.ts` that scaffold writes loads with `@neon/config`, and declares a python314
//     template's function with that runtime
//
// Runtime: Node 20.19 or later, or Bun. npm installs the checker's own dependencies into a temporary
// directory, through whatever registry npm is configured for.
//
// Usage:
//   node .github/scripts/check-registry.mjs                 # every template
//   node .github/scripts/check-registry.mjs basic sentry    # only these
//
// Environment:
//   NEON_CLI   the command that runs the Neon CLI, 9.14.0 or later (the first that reads a
//              template's neon.ts). Defaults to `npx -y neon@latest`.

import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const DEPENDENCIES = [
  "ajv@8.20.0",
  "ajv-formats@3.0.1",
  "@neon/config@1.19.0",
  "@neon/config-runtime@1.18.0",
];
const MIN_CLI = [9, 14, 0];

const repoRoot = execFileSync("git", ["rev-parse", "--show-toplevel"], {
  encoding: "utf8",
}).trim();
const registryDir = path.join(repoRoot, "registry");
const isCI = Boolean(process.env.GITHUB_ACTIONS);
const cli = (process.env.NEON_CLI ?? "npx -y neon@latest").split(" ");

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`${path.relative(repoRoot, file)}: ${error instanceof Error ? error.message : error}`);
  }
}

function annotate(file, message) {
  if (isCI) {
    const data = message.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
    console.log(`::error file=${path.relative(repoRoot, file)}::${data}`);
  }
}

function runCli(args, options = {}) {
  return spawnSync(cli[0], [...cli.slice(1), ...args], { encoding: "utf8", ...options });
}

function assertCliVersion() {
  const result = runCli(["--version"]);
  const version = result.stdout.trim().split("\n").pop() ?? "";
  const parts = version.split(".").map(Number);
  const newer = parts.length === 3 && parts.every(Number.isInteger) &&
    (parts[0] - MIN_CLI[0] || parts[1] - MIN_CLI[1] || parts[2] - MIN_CLI[2]) >= 0;
  if (result.status !== 0 || !newer) {
    throw new Error(
      `NEON_CLI (${cli.join(" ")}) must run neon ${MIN_CLI.join(".")} or later, which reads a template's neon.ts. It printed: ${(result.stdout + result.stderr).trim() || "nothing"}`,
    );
  }
  return version;
}

function installDependencies(dir) {
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ private: true, type: "module" }));
  const result = spawnSync(
    "npm",
    ["install", "--no-audit", "--no-fund", "--ignore-scripts", "--save-exact", ...DEPENDENCIES],
    { cwd: dir, encoding: "utf8" },
  );
  if (result.status !== 0) {
    throw new Error(`npm install ${DEPENDENCIES.join(" ")} failed:\n${result.stderr}`);
  }
}

const load = (dir, specifier) => import(pathToFileURL(path.join(dir, "node_modules", specifier)).href);

/**
 * The modules a template ships: each operation's source, or `functions/index.ts` without
 * operations. A python314 template ships the files it lists instead.
 */
const modulesOf = (template) => {
  if (template.runtime === "python314") return (template.files ?? []).map((file) => `functions/${file}`);
  return template.operations?.length ? template.operations.map((op) => op.source) : ["functions/index.ts"];
};

async function main() {
  const only = process.argv.slice(2);
  const version = assertCliVersion();
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "check-registry-"));
  try {
    installDependencies(work);
    const { default: Ajv } = await load(work, "ajv/dist/2020.js");
    const { default: addFormats } = await load(work, "ajv-formats/dist/index.js");
    const { loadConfigFromFile } = await load(work, "@neon/config-runtime/dist/index.js");
    const ajv = new Ajv({ allErrors: true, strict: false });
    addFormats(ajv);
    const schema = (name) => ajv.compile(readJson(path.join(registryDir, "schemas", name)));
    const validRegistry = schema("registry.schema.json");
    const validTemplate = schema("template.schema.json");

    const failures = [];
    const fail = (file, id, message) => {
      failures.push(`${id}: ${message}`);
      annotate(file, message);
    };
    // For problems found outside a template's own block, which prints its problems itself.
    const report = (file, id, message) => {
      console.log(`FAIL  ${id}\n      ${message}`);
      fail(file, id, message);
    };

    const indexFile = path.join(registryDir, "registry.json");
    const index = readJson(indexFile);
    if (!validRegistry(index)) report(indexFile, "registry.json", ajv.errorsText(validRegistry.errors));
    const listed = new Set(index.templates.map((entry) => path.dirname(entry.path)));
    for (const dir of fs.readdirSync(registryDir)) {
      if (fs.existsSync(path.join(registryDir, dir, "template.json")) && !listed.has(dir)) {
        report(path.join(registryDir, dir, "template.json"), dir, "has a template.json but no entry in registry.json");
      }
    }

    const entries = index.templates.filter((entry) => only.length === 0 || only.includes(entry.id));
    for (const id of only) {
      if (!entries.some((entry) => entry.id === id)) report(indexFile, id, "is not in registry.json");
    }
    console.log(`Checking ${entries.length} templates with neon ${version}.`);

    for (const entry of entries) {
      const templateFile = path.join(registryDir, entry.path);
      const templateDir = path.dirname(templateFile);
      const problems = [];
      if (!fs.existsSync(templateFile)) {
        report(indexFile, entry.id, `${entry.path} does not exist`);
        continue;
      }
      let template;
      try {
        template = readJson(templateFile);
      } catch (error) {
        report(templateFile, entry.id, error.message);
        continue;
      }
      if (!validTemplate(template)) problems.push(ajv.errorsText(validTemplate.errors));
      if (template.id !== entry.id || path.basename(templateDir) !== entry.id) {
        problems.push(`its folder, template.json id (${template.id}), and registry entry must all be ${entry.id}`);
      }
      const modules = modulesOf(template);
      for (const module of modules) {
        if (!fs.existsSync(path.join(templateDir, module))) problems.push(`${module} does not exist`);
      }
      const functionsDir = path.join(templateDir, "functions");
      const configs = fs.existsSync(functionsDir)
        ? fs.readdirSync(functionsDir).filter((file) => file.endsWith(".neon.ts"))
        : [];
      for (const config of configs) {
        const module = `functions/${config.replace(/\.neon\.ts$/, ".ts")}`;
        if (!modules.includes(module)) {
          problems.push(`functions/${config} sits next to no module the template ships, so the CLI never reads it`);
        }
      }

      if (problems.length === 0) {
        // Inside the dependency directory, so the generated neon.ts resolves @neon/config.
        const project = fs.mkdtempSync(path.join(work, `${entry.id}-`));
        const scaffold = runCli(
          ["functions", "new", entry.id, "-y", "--no-install", ...(template.operations?.length ? ["--all-operations"] : [])],
          { cwd: project, env: { ...process.env, NEON_FUNCTION_REGISTRY_DIR: registryDir, NO_COLOR: "1" } },
        );
        if (scaffold.status !== 0) {
          problems.push(`neon functions new failed:\n${(scaffold.stderr || scaffold.stdout).trim()}`);
        } else {
          // A scaffolded neon.ts reads each variable from process.env; values are not checked here.
          const unset = (template.environment ?? []).filter((v) => process.env[v.name] === undefined);
          for (const v of unset) process.env[v.name] = "check-registry";
          try {
            const { config } = await loadConfigFromFile({ path: path.join(project, "neon.ts") });
            const declared = Object.values(config.functions ?? {});
            if (declared.length === 0) problems.push("the scaffolded neon.ts declares no function");
            if (template.runtime === "python314" && !declared.every((fn) => fn.runtime === "python314")) {
              problems.push('the scaffolded neon.ts does not declare the function with runtime: "python314"');
            }
          } catch (error) {
            problems.push(`the scaffolded neon.ts does not load: ${error instanceof Error ? error.message : error}`);
          } finally {
            for (const v of unset) delete process.env[v.name];
          }
        }
      }

      if (problems.length === 0) {
        console.log(`ok    ${entry.id}${configs.length ? ` (${configs.join(", ")})` : ""}`);
      } else {
        console.log(`FAIL  ${entry.id}`);
        for (const problem of problems) {
          console.log(`      ${problem.replaceAll("\n", "\n      ")}`);
          fail(templateFile, entry.id, problem);
        }
      }
    }

    if (failures.length > 0) {
      console.log(`\n${failures.length} problem${failures.length === 1 ? "" : "s"}.`);
      process.exitCode = 1;
    }
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

await main();
