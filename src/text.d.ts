// Bun's text import attribute: `import text from "./x.md" with { type: "text" }` yields the file content.
// TypeScript has no built-in module declaration for .md, so buildSystem's import needs this one.
declare module "*.md" {
  const text: string;
  export default text;
}
