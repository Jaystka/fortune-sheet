// tell Node that dist/cjs is CommonJS even if a consumer sets "type": "module"
require("fs").writeFileSync(require("path").join(__dirname, "../dist/cjs/package.json"), '{"type":"commonjs"}\n');
