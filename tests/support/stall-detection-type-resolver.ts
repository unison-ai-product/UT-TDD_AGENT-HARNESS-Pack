import ts from "typescript";
import { stallModulePath } from "./stall-detection-fixture.ts";

/** StallInput の型 (継承・参照先を含む) が持つ property 名を、型検査器で解決して集める。 */
export function resolveStallInputType() {
  const path = stallModulePath();
  const program = ts.createProgram([path], {
    target: ts.ScriptTarget.ES2023,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    allowImportingTsExtensions: true,
    noEmit: true,
    strict: true,
    skipLibCheck: true,
    types: [],
  });
  const checker = program.getTypeChecker();
  const source = program.getSourceFile(path);
  const moduleSymbol = source ? checker.getSymbolAtLocation(source) : undefined;
  const exported = moduleSymbol ? checker.getExportsOfModule(moduleSymbol) : [];
  const detect = exported.find((candidate) => candidate.name === "detectStalls");
  if (!source || !detect) throw new Error("detectStalls is not exported");
  // StallInput の export の有無に依らず、公開関数 detectStalls の第 1 引数の型を解決する。
  const detectType = checker.getTypeOfSymbolAtLocation(detect, detect.valueDeclaration ?? source);
  const firstParameter = detectType.getCallSignatures()[0]?.getParameters()[0];
  if (!firstParameter) throw new Error("detectStalls has no input parameter");
  const names = (type: ts.Type, seen = new Set<ts.Type>(), out = new Set<string>()) => {
    if (seen.has(type)) return out;
    seen.add(type);
    if (type.isUnionOrIntersection()) {
      for (const member of type.types) names(member, seen, out);
      return out;
    }
    const element = type.getNumberIndexType();
    if (element) names(element, seen, out);
    if (!(type.flags & ts.TypeFlags.Object)) return out;
    for (const property of checker.getPropertiesOfType(type)) {
      // 組み込み lib の property (Array の toLocaleString など) は StallInput の項目ではない。
      const declarations = property.declarations ?? [];
      const inLib =
        declarations.length > 0 &&
        declarations.every((node) => program.isSourceFileDefaultLibrary(node.getSourceFile()));
      if (inLib) continue;
      out.add(property.name);
      const node = property.valueDeclaration ?? source;
      names(checker.getTypeOfSymbolAtLocation(property, node), seen, out);
    }
    return out;
  };
  const inputType = checker.getTypeOfSymbolAtLocation(
    firstParameter,
    firstParameter.valueDeclaration ?? source,
  );
  const thresholds = inputType.getProperty("thresholds");
  const thresholdType = thresholds
    ? checker.getTypeOfSymbolAtLocation(thresholds, thresholds.valueDeclaration ?? source)
    : undefined;
  return {
    allNames: names(inputType),
    thresholdNames: thresholdType ? names(thresholdType) : new Set<string>(),
  };
}
