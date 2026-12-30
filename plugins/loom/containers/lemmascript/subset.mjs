// lsc に渡してよい TypeScript かを、構文木で決める。使い方: node subset.mjs <file> [<entry_symbol>]
// lsc は、読まない文・指示・型の合わない名前を黙って捨てるか、別の意味の Lean に写す。受け入れるものだけをここに書き、ほかは全て拒む。
// 終了コード: 受け入れれば 0、拒めば 3（標準出力に「行: 理由」）。この検査の側の故障は、node の異常終了の 1 になる。
// 項目を足すときは、tests/fixtures/lemmascript に、node と Lean の値が一致する例も足す。
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Node, Project, ScriptTarget, SyntaxKind, ts } from "ts-morph";
import { parseExpr } from "./tools/dist/specparser.js";

class Refusal extends Error {}

const ANNOTATION = /^\/\/@ (\w+) (.+)$/;
const NAT = /^(\\result|\w+) nat$/;
const PER_FUNCTION = ["requires", "ensures", "decreases", "type", "contract"];
const PER_LOOP = ["invariant", "decreases", "done_with"];
const NUMBER = "number", BOOLEAN = "boolean", STRING = "string";
const PRIMITIVES = [NUMBER, BOOLEAN, STRING];
// 演算子 → 両辺の型（null は、同じ基本型どうし）。% は quotient が見る。
const OPERANDS = {
  "+": NUMBER, "-": NUMBER, "*": NUMBER, "<": NUMBER, "<=": NUMBER, ">": NUMBER, ">=": NUMBER,
  "===": null, "!==": null, "&&": BOOLEAN, "||": BOOLEAN,
};
const OBJECT_DECLARATIONS = [SyntaxKind.InterfaceDeclaration, SyntaxKind.TypeAliasDeclaration, SyntaxKind.ObjectLiteralExpression];
const ASSIGNMENTS = ["=", "+=", "-=", "*="];
const MATH_OF_TWO = ["max", "min"];
const MATH_OF_QUOTIENT = ["floor", "trunc"];

// `//@` の式を直した TypeScript にだけ現れる名前。`$` は本文の名前に使えない（checkSource）。
const RESULT = "$result", QUANTIFIED = "$quantified";

/** `//@` の式を、本文の式と同じ検査を通すための TypeScript に直す。 */
function toTypeScript(e) {
  const go = toTypeScript;
  switch (e.kind) {
    case "result": return RESULT;
    case "var": return e.name;
    case "num": return String(e.value);
    case "str": return JSON.stringify(e.value);
    case "bool": return String(e.value);
    case "unop": return `(${e.op}${go(e.expr)})`;
    case "binop":
      if (e.op === "==>") return `(!${go(e.left)} || ${go(e.right)})`;
      if (e.op === "<==>") return `(${go(e.left)} === ${go(e.right)})`;
      return `(${go(e.left)} ${e.op} ${go(e.right)})`;
    case "conditional": return `(${go(e.cond)} ? ${go(e.then)} : ${go(e.else)})`;
    case "index": return `${go(e.obj)}[${go(e.idx)}]`;
    case "field": return `${go(e.obj)}.${e.field}`;
    case "call": return `${go(e.fn)}(${e.args.map(go).join(", ")})`;
    case "forall": case "exists":
      if (!["int", "nat"].includes(e.varType)) throw new Refusal(`量化変数の型 ${e.varType} は受けない`);
      return `${QUANTIFIED}((${e.var}: number) => ${go(e.body)})`;
    default: throw new Refusal(`${e.kind} は受けない`);
  }
}

class Subset {
  constructor(text) {
    this.text = text;
    // lsc の SourceProjects と同じ設定に、型の検査を厳しくする項目だけを足す
    this.project = new Project({
      useInMemoryFileSystem: true,
      compilerOptions: {
        strict: true, target: ScriptTarget.ESNext, lib: ["lib.esnext.d.ts"], types: [],
        moduleDetection: ts.ModuleDetectionKind.Force, noEmit: true,
        noImplicitReturns: true, allowUnreachableCode: false, allowUnusedLabels: false,
      },
    });
    this.source = this.project.createSourceFile("/source.ts", text);
    this.topLevel = new Set();
    this.annotations = 0;
    /** 型と名前を別の関数の中で確かめる `//@` の式。 */
    this.specs = [];
  }

  refuse(node, why) {
    throw new Refusal(`${this.lineOf(node)}: ${why}`);
  }

  lineOf(node) {
    const line = node.getStartLineNumber();
    if (node.getSourceFile() === this.source) return line;
    return this.specs[line - this.specStart].line;
  }

  refuseKind(node) {
    this.refuse(node, `${node.getKindName()} は受けない: ${node.getText().split("\n")[0].slice(0, 80)}`);
  }

  check(entry) {
    this.checkSource();
    for (const statement of this.source.getStatements()) {
      const name = statement.getName?.() ?? statement.getDeclarations?.()[0]?.getName();
      if (name) this.topLevel.add(name);
    }
    this.source.getStatements().forEach(s => this.topStatement(s));
    const written = this.text.split("//@").length - 1;
    if (written !== this.annotations) {
      throw new Refusal(`//@ が ${written} 個あり、契約として読む場所にあるのは ${this.annotations} 個`);
    }
    this.checkSpecs();
    const target = this.source.getFunction(entry ?? "");
    if (target && !this.annotationsOf(target).some(a => a.keyword === "ensures")) {
      this.refuse(target, `${entry} に //@ ensures が無い`);
    }
  }

  checkSource() {
    // 型の検査を黙らせるか、別のファイルを読ませるコメント
    const directive = this.text.match(/@ts-[\w-]*|^\s*\/\/\/.*/m);
    if (directive) throw new Refusal(`${directive[0].trim()} は受けない`);
    this.checkTypes(this.source);
    for (const id of this.source.getDescendantsOfKind(SyntaxKind.Identifier)) {
      if (!/^[A-Za-z]\w*$/.test(id.getText())) this.refuse(id, `名前 ${id.getText()} は受けない`);
    }
  }

  checkTypes(file) {
    const [found] = this.project.getProgram().getSyntacticDiagnostics(file)
      .concat(this.project.getProgram().getSemanticDiagnostics(file));
    if (!found) return;
    const line = found.getLineNumber() ?? 1;
    const where = file === this.source ? line : this.specs[line - this.specStart].line;
    const message = ts.flattenDiagnosticMessageText(found.compilerObject.messageText, " ");
    throw new Refusal(`${where}: TypeScript の誤り: ${message}`);
  }

  // ── 宣言 ──

  topStatement(node) {
    if (Node.isFunctionDeclaration(node)) return this.functionDeclaration(node);
    if (Node.isInterfaceDeclaration(node)) {
      if (node.getExtends().length || node.getTypeParameters().length) this.refuseKind(node);
      return this.fields(node, node.getName());
    }
    if (Node.isTypeAliasDeclaration(node)) {
      const type = node.getTypeNode();
      if (node.getTypeParameters().length || !Node.isTypeLiteral(type)) this.refuseKind(node);
      return this.fields(type, node.getName());
    }
    if (!Node.isVariableStatement(node)) this.refuseKind(node);
    const declaration = this.singleDeclaration(node.getDeclarationList());
    const initializer = declaration.getInitializer();
    const value = Node.isPrefixUnaryExpression(initializer) ? initializer.getOperand() : initializer;
    const literal = Node.isNumericLiteral(value) || Node.isStringLiteral(value) || Node.isTrueLiteral(value) || Node.isFalseLiteral(value);
    if (node.getDeclarationKind() !== "const" || !literal) this.refuse(node, "最上位の変数は、直値の const だけを受ける");
    this.declaredName(declaration.getNameNode(), new Map());
    this.expression(initializer, new Map());
  }

  fields(node, name) {
    if (!/^[A-Z]/.test(name)) this.refuse(node, `型の名前 ${name} は大文字で始める`);
    for (const member of node.getMembers()) {
      if (!Node.isPropertySignature(member) || member.hasQuestionToken() || !Node.isIdentifier(member.getNameNode())) {
        this.refuseKind(member);
      }
      this.typeNode(member.getTypeNode(), member);
    }
  }

  functionDeclaration(node) {
    const plain = node.isImplementation() && !node.getOverloads().length && !node.isAsync()
      && !node.isGenerator() && !node.isDefaultExport() && !node.getTypeParameters().length;
    if (!plain) this.refuse(node, "本文が 1 つの、普通の function だけを受ける");
    const name = node.getName();
    if (!/^[a-z]/.test(name)) this.refuse(node, `関数の名前 ${name} は小文字で始める`);
    const env = new Map();
    for (const parameter of node.getParameters()) {
      if (parameter.hasQuestionToken() || parameter.isRestParameter() || parameter.hasInitializer()) this.refuseKind(parameter);
      this.typeNode(parameter.getTypeNode(), parameter);
      this.declare(parameter.getNameNode(), env);
    }
    this.typeNode(node.getReturnTypeNode(), node);
    const parameters = new Set(env.keys());
    const result = new Map(env).set(RESULT, node.getReturnTypeNode().getText());
    for (const { keyword, text, line } of this.annotationsOf(node)) {
      this.annotations++;
      if (!PER_FUNCTION.includes(keyword)) throw new Refusal(`${line}: 関数の //@ ${keyword} は受けない`);
      if (keyword === "type") this.natural(node, text, line);
      else if (keyword !== "contract") this.spec(text, line, keyword === "ensures" ? result : env, keyword === "decreases");
    }
    this.block(node.getBody(), env, { parameters, inLoop: false });
  }

  /** `//@ type <名前> nat`。負になりうる値の代入は、生成した Lean の型か assertGadget の検査が落とす。 */
  natural(fn, text, line) {
    const name = text.match(NAT)?.[1];
    if (!name) throw new Refusal(`${line}: //@ type は「<名前> nat」だけを受ける`);
    const types = name === "\\result" ? [fn.getReturnType()]
      : [...fn.getParameters(), ...fn.getDescendantsOfKind(SyntaxKind.VariableDeclaration)]
        .filter(d => d.getName() === name).map(d => d.getType());
    if (!types.length || types.some(t => t.getBaseTypeOfLiteralType().getText() !== NUMBER)) {
      throw new Refusal(`${line}: ${name} は、この関数の number の引数・変数・返り値でない`);
    }
  }

  declaredName(node, env) {
    if (!Node.isIdentifier(node)) this.refuseKind(node);
    const name = node.getText();
    if (name === "Math" || env.has(name)) this.refuse(node, `名前 ${name} の重なりは受けない`);
    return name;
  }

  declare(node, env) {
    const name = this.declaredName(node, env);
    if (this.topLevel.has(name)) this.refuse(node, `名前 ${name} の重なりは受けない`);
    if (!/^[a-z]/.test(name)) this.refuse(node, `変数の名前 ${name} は小文字で始める`);
    env.set(name, node.getType().getBaseTypeOfLiteralType().getText(node));
  }

  singleDeclaration(list) {
    const declarations = list.getDeclarations();
    if (list.getDeclarationKind() === "var" || declarations.length !== 1 || !declarations[0].hasInitializer()) {
      this.refuse(list, "初期値のある const か let を 1 つずつ書く");
    }
    return declarations[0];
  }

  // ── 型 ──

  typeNode(node, owner) {
    if (!node) this.refuse(owner, "型を書く");
    if (Node.isArrayTypeNode(node)) return this.typeNode(node.getElementTypeNode(), owner);
    if (Node.isTypeReference(node) && !node.getTypeArguments().length && this.topLevel.has(node.getText())) return;
    if (!PRIMITIVES.includes(node.getText())) this.refuseKind(node);
  }

  /** 式の型を、基本型の名前・"array"・"object" のどれかにする。 */
  kind(node) {
    const type = node.getType().getBaseTypeOfLiteralType();
    if (PRIMITIVES.includes(type.getText())) return type.getText();
    if (type.isArray()) return "array";
    const declared = (type.getAliasSymbol() ?? type.getSymbol())?.getDeclarations() ?? [];
    if (declared.length && declared.every(d => OBJECT_DECLARATIONS.includes(d.getKind()) && !d.getSourceFile().isDeclarationFile())) return "object";
    return this.refuse(node, `型 ${type.getText(node)} は受けない: ${node.getText()}`);
  }

  expect(node, kind, env) {
    this.expression(node, env);
    if (this.kind(node) !== kind) this.refuse(node, `${kind} でない: ${node.getText()}`);
  }

  // ── 文 ──

  block(node, outer, context) {
    const env = new Map(outer);
    const statements = Node.isBlock(node) ? node.getStatements() : [node];
    for (const statement of statements) this.statement(statement, env, context);
  }

  statement(node, env, context) {
    if (Node.isVariableStatement(node)) return this.variable(node.getDeclarationList(), env);
    if (Node.isExpressionStatement(node)) return this.assignment(node.getExpression(), env, context);
    if (Node.isIfStatement(node)) {
      this.expect(node.getExpression(), BOOLEAN, env);
      this.block(node.getThenStatement(), env, context);
      if (node.getElseStatement()) this.block(node.getElseStatement(), env, context);
      return;
    }
    if (Node.isWhileStatement(node)) {
      this.expect(node.getExpression(), BOOLEAN, env);
      return this.loopBody(node.getStatement(), env, context);
    }
    if (Node.isForStatement(node)) {
      const [initializer, condition, update] = [node.getInitializer(), node.getCondition(), node.getIncrementor()];
      if (!Node.isVariableDeclarationList(initializer) || !condition || !update) this.refuse(node, "for の 3 つの欄を全て書く");
      const inner = new Map(env);
      this.variable(initializer, inner);
      this.expect(condition, BOOLEAN, inner);
      this.assignment(update, inner, context);
      return this.loopBody(node.getStatement(), inner, context);
    }
    if (Node.isReturnStatement(node)) {
      if (context.inLoop) this.refuse(node, "ループの中の return は受けない。変数に入れて break する");
      return this.expression(node.getExpression(), env);
    }
    if ((Node.isBreakStatement(node) || Node.isContinueStatement(node)) && !node.getLabel()) return;
    this.refuseKind(node);
  }

  variable(list, env) {
    const declaration = this.singleDeclaration(list);
    if (declaration.getTypeNode()) this.typeNode(declaration.getTypeNode(), declaration);
    this.expression(declaration.getInitializer(), env);
    this.declare(declaration.getNameNode(), env);
  }

  assignment(node, env, { parameters }) {
    let target;
    if (Node.isPrefixUnaryExpression(node) || Node.isPostfixUnaryExpression(node)) {
      if (![SyntaxKind.PlusPlusToken, SyntaxKind.MinusMinusToken].includes(node.getOperatorToken())) this.refuseKind(node);
      target = node.getOperand();
    } else if (Node.isBinaryExpression(node) && ASSIGNMENTS.includes(node.getOperatorToken().getText())) {
      target = node.getLeft();
      const operator = node.getOperatorToken().getText();
      if (operator === "=") this.expression(node.getRight(), env);
      else this.expect(node.getRight(), NUMBER, env);
      if (operator !== "=" && this.kind(target) !== NUMBER) this.refuseKind(node);
    } else {
      this.refuseKind(node);
    }
    if (!Node.isIdentifier(target) || !env.has(target.getText()) || parameters.has(target.getText())) {
      this.refuse(node, `局所変数でないものへの代入は受けない: ${node.getText()}`);
    }
  }

  loopBody(body, env, context) {
    if (!Node.isBlock(body)) this.refuse(body, "ループの本文は { } で囲む");
    for (const { keyword, text, line } of this.leading(anchorOf(body))) {
      this.annotations++;
      if (!PER_LOOP.includes(keyword)) throw new Refusal(`${line}: ループの //@ ${keyword} は受けない`);
      this.spec(text, line, env, keyword === "decreases");
    }
    this.block(body, env, { ...context, inLoop: true });
  }

  // ── 式 ──

  expression(node, env) {
    if (node.hasQuestionDotToken?.()) this.refuseKind(node);
    if (Node.isParenthesizedExpression(node)) return this.expression(node.getExpression(), env);
    if (Node.isTrueLiteral(node) || Node.isFalseLiteral(node)) return;
    if (Node.isNumericLiteral(node)) return this.integer(node);
    if (Node.isStringLiteral(node)) {
      if (!/^[ !#-[\]-~]*$/.test(node.getLiteralValue())) this.refuse(node, `ASCII の文字だけの文字列を受ける: ${node.getText()}`);
      return;
    }
    if (Node.isIdentifier(node)) {
      this.kind(node);
      if (!env.has(node.getText()) && !this.topLevel.has(node.getText())) this.refuse(node, `宣言の無い名前 ${node.getText()}`);
      return;
    }
    if (Node.isPrefixUnaryExpression(node)) {
      const kind = { [SyntaxKind.MinusToken]: NUMBER, [SyntaxKind.ExclamationToken]: BOOLEAN }[node.getOperatorToken()];
      return kind ? this.expect(node.getOperand(), kind, env) : this.refuseKind(node);
    }
    if (Node.isBinaryExpression(node)) return this.binary(node, env);
    if (Node.isConditionalExpression(node)) {
      this.expect(node.getCondition(), BOOLEAN, env);
      this.expression(node.getWhenTrue(), env);
      return this.expect(node.getWhenFalse(), this.kind(node.getWhenTrue()), env);
    }
    if (Node.isElementAccessExpression(node)) {
      this.expect(node.getExpression(), "array", env);
      this.expect(node.getArgumentExpression(), NUMBER, env);
      return void this.kind(node);
    }
    if (Node.isPropertyAccessExpression(node)) {
      this.expression(node.getExpression(), env);
      const receiver = this.kind(node.getExpression());
      if (receiver === "object" || (receiver === "array" && node.getName() === "length")) return void this.kind(node);
    }
    if (Node.isObjectLiteralExpression(node)) {
      for (const property of node.getProperties()) {
        if (!Node.isPropertyAssignment(property) || !Node.isIdentifier(property.getNameNode())) this.refuseKind(property);
        this.expression(property.getInitializer(), env);
      }
      return;
    }
    if (Node.isCallExpression(node)) return this.call(node, env);
    this.refuseKind(node);
  }

  integer(node, least = 0) {
    const value = Number(node.getText());
    if (!/^\d+$/.test(node.getText()) || !Number.isSafeInteger(value) || value < least) {
      this.refuse(node, `${least} 以上の安全な整数の直値でない: ${node.getText()}`);
    }
  }

  /** 商と余り。Lean の割り算が JavaScript と一致するのは、除数が正のとき。 */
  quotient(node, env) {
    this.expect(node.getLeft(), NUMBER, env);
    if (!Node.isNumericLiteral(node.getRight())) this.refuse(node, `除数は正の整数の直値だけを受ける: ${node.getText()}`);
    this.integer(node.getRight(), 1);
  }

  binary(node, env) {
    const operator = node.getOperatorToken().getText();
    if (operator === "%") return this.quotient(node, env);
    if (!Object.hasOwn(OPERANDS, operator)) this.refuseKind(node);
    const operands = OPERANDS[operator] ?? this.kind(node.getLeft());
    if (!PRIMITIVES.includes(operands)) this.refuse(node, `配列とオブジェクトの比較は受けない: ${node.getText()}`);
    this.expect(node.getLeft(), operands, env);
    this.expect(node.getRight(), operands, env);
  }

  call(node, env) {
    const callee = node.getExpression();
    const args = node.getArguments();
    if (callee.getText() === QUANTIFIED) {
      const inner = new Map(env);
      this.declare(args[0].getParameters()[0].getNameNode(), inner);
      return this.expect(args[0].getBody(), BOOLEAN, inner);
    }
    if (Node.isPropertyAccessExpression(callee) && callee.getExpression().getText() === "Math") {
      if (MATH_OF_TWO.includes(callee.getName()) && args.length === 2) {
        return args.forEach(a => this.expect(a, NUMBER, env));
      }
      const quotient = Node.isParenthesizedExpression(args[0]) ? args[0].getExpression() : args[0];
      if (MATH_OF_QUOTIENT.includes(callee.getName()) && Node.isBinaryExpression(quotient) && quotient.getOperatorToken().getText() === "/") {
        return this.quotient(quotient, env);
      }
    }
    if (!Node.isIdentifier(callee) || env.has(callee.getText()) || !this.source.getFunction(callee.getText())) this.refuseKind(node);
    args.forEach(a => this.expression(a, env));
    this.kind(node);
  }

  // ── //@ ──

  annotationsOf(fn) {
    return [...this.leading(fn), ...this.leading(anchorOf(fn.getBody()))];
  }

  leading(node) {
    return node.getLeadingCommentRanges().filter(r => r.getText().includes("//@")).map(range => {
      const line = this.source.getLineAndColumnAtPos(range.getPos()).line;
      const [, keyword, text] = range.getText().trimEnd().match(ANNOTATION) ?? [];
      if (!keyword) throw new Refusal(`${line}: //@ の形が違う: ${range.getText()}`);
      return { keyword, text: text.trim(), line };
    });
  }

  spec(text, line, env, isMeasure) {
    try {
      let parsed = parseExpr(text);
      // decreases だけは、Lean の自然数へ直す `.toNat` を外側に書ける
      if (isMeasure && parsed.kind === "field" && parsed.field === "toNat") parsed = parsed.obj;
      const parameters = [...env].map(([name, type]) => `${name}: ${type}`).join(", ");
      const code = `export function $spec${this.specs.length}(${parameters}): ${isMeasure ? NUMBER : BOOLEAN} { return ${toTypeScript(parsed)}; }`;
      this.specs.push({ line, env, code, kind: isMeasure ? NUMBER : BOOLEAN });
    } catch (error) {
      // parseExpr は、読めない式を素の Error で返す
      if (!(error instanceof Refusal) && error.constructor !== Error) throw error;
      throw new Refusal(`${line}: //@ の式を受けない: ${error.message}`);
    }
  }

  checkSpecs() {
    // 本文の後ろに足して、本文と同じ最上位の名前で解決する
    const prelude = `declare function ${QUANTIFIED}(body: (bound: number) => boolean): boolean;`;
    const file = this.project.createSourceFile("/specs.ts", [this.text, prelude, ...this.specs.map(s => s.code)].join("\n"));
    this.specStart = file.getEndLineNumber() - this.specs.length + 1;
    this.checkTypes(file);
    const functions = file.getFunctions().slice(file.getFunctions().length - this.specs.length);
    this.specs.forEach(({ env, kind }, i) => {
      this.expect(functions[i].getStatements()[0].getExpression(), kind, env);
    });
  }
}

/** lsc が本文の先頭の `//@` を読む節点。文が無ければ閉じ括弧。 */
function anchorOf(body) {
  return body.getStatements()[0] ?? body.getLastChildByKindOrThrow(SyntaxKind.CloseBraceToken);
}

/** 受け入れるなら null、拒むならその理由。 */
export function refusal(text, entry) {
  try {
    new Subset(text).check(entry);
    return null;
  } catch (error) {
    if (error instanceof Refusal) return error.message;
    throw error;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [file, entry] = process.argv.slice(2);
  const why = refusal(fs.readFileSync(file, "utf8"), entry);
  if (why) {
    console.log(why);
    process.exitCode = 3;
  }
}
