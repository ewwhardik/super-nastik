// Unit tests for Go and Rust language analyzers.
import assert from "node:assert/strict";
import { analyze as analyzeGo, isGo } from "../../src/go.js";
import { analyze as analyzeRust, isRust } from "../../src/rust.js";
import { languageOf, isIndexable, analyzeSource } from "../../src/language.js";

export default function register(test) {
  test("languageOf correctly recognizes go and rust files", () => {
    assert.equal(languageOf("main.go"), "go");
    assert.equal(languageOf("src/lib.rs"), "rust");
    assert.equal(languageOf("index.js"), "javascript");
    assert.equal(languageOf("script.py"), "python");
    assert.equal(languageOf("unknown.txt"), null);
    assert.equal(isIndexable("pkg/server.go"), true);
    assert.equal(isIndexable("crates/engine/src/main.rs"), true);
  });

  test("go analyzer extracts package, imports, functions, structs and methods", () => {
    const code = `
package server

import (
	"fmt"
	"net/http"
)

type Config struct {
	Port int
}

func NewConfig() *Config {
	return &Config{Port: 8080}
}

func (c *Config) Start() error {
	fmt.Println(c.Port)
	return nil
}
`;
    const res = analyzeGo(code, { file: "server.go" });
    assert.equal(res.language, "go");
    assert.equal(res.package, "server");
    assert.equal(res.imports.length, 2);
    assert.equal(res.imports[0].source, "fmt");
    assert.equal(res.imports[1].source, "net/http");

    // Check declarations
    const decls = Object.values(res.declarations);
    const structDecl = decls.find((d) => d.name === "Config" && d.kind === "struct");
    assert.ok(structDecl, "Config struct should be declared");
    assert.equal(structDecl.exported, true);

    const funcDecl = decls.find((d) => d.name === "NewConfig");
    assert.ok(funcDecl, "NewConfig func should be declared");
    assert.equal(funcDecl.exported, true);

    const methodDecl = decls.find((d) => d.name === "Start");
    assert.ok(methodDecl, "Start method should be declared");
    assert.equal(methodDecl.receiver, "Config");
    assert.equal(methodDecl.exported, true);

    // Check calls
    assert.ok(res.calls.some((c) => c.callee === "fmt.Println"));
  });

  test("rust analyzer extracts modules, uses, functions, structs, traits and impls", () => {
    const code = `
pub mod config;

use std::collections::HashMap;

pub struct Server {
    port: u16,
}

pub trait Router {
    fn route(&self);
}

impl Server {
    pub fn new(port: u16) -> Self {
        println!("Server port: {}", port);
        Server { port }
    }
}
`;
    const res = analyzeRust(code, { file: "server.rs" });
    assert.equal(res.language, "rust");
    assert.equal(res.imports.length, 1);
    assert.equal(res.imports[0].source, "std::collections::HashMap");

    const decls = Object.values(res.declarations);
    const modDecl = decls.find((d) => d.name === "config");
    assert.ok(modDecl, "config module should be declared");

    const structDecl = decls.find((d) => d.name === "Server" && d.kind === "struct");
    assert.ok(structDecl, "Server struct should be declared");
    assert.equal(structDecl.exported, true);

    const traitDecl = decls.find((d) => d.name === "Router" && d.kind === "trait");
    assert.ok(traitDecl, "Router trait should be declared");

    const implDecl = decls.find((d) => d.kind === "impl");
    assert.ok(implDecl, "Server impl should be declared");

    const fnDecl = decls.find((d) => d.name === "new");
    assert.ok(fnDecl, "new fn should be declared");
    assert.equal(fnDecl.exported, true);
  });

  test("analyzeSource dispatches across python, go, rust and javascript transparently", () => {
    const goRes = analyzeSource("package main\nfunc Run() {}", { file: "app.go" });
    assert.equal(goRes.language, "go");

    const rustRes = analyzeSource("pub fn run() {}", { file: "app.rs" });
    assert.equal(rustRes.language, "rust");

    const jsRes = analyzeSource("function run() {}", { file: "app.js" });
    assert.equal(jsRes.language, "javascript");

    const pyRes = analyzeSource("def run():\n    pass\n", { file: "app.py" });
    assert.equal(pyRes.language, "python");
  });
}
