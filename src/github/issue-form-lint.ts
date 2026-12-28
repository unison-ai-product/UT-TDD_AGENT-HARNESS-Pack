/**
 * Issue Form の必須欄 lint (#2477、UTV4-AC-046 (c) / AC-060 (a))。
 * 契約は dev/docs/design/harness/L6-function-design/label-control-hold-backflow.md §3。
 */

export interface FormRule {
  labels: string[];
  requiredInputs: string[];
}

interface FormBodyEntry {
  type?: unknown;
  id?: unknown;
  validations?: { required?: unknown } | null;
}

export function lintIssueForm(form: unknown, rule: FormRule): string[] {
  const record = (form !== null && typeof form === "object" ? form : {}) as {
    labels?: unknown;
    body?: unknown;
  };
  const labels = Array.isArray(record.labels) ? record.labels : [];
  const body = (Array.isArray(record.body) ? record.body : []) as (FormBodyEntry | null)[];
  const findings: string[] = [];
  for (const label of rule.labels) {
    if (!labels.includes(label)) findings.push(`form_label_missing:${label}`);
  }
  for (const id of rule.requiredInputs) {
    const entry = body.find(
      (candidate) =>
        candidate?.id === id && (candidate.type === "input" || candidate.type === "textarea"),
    );
    if (entry === undefined) findings.push(`form_input_missing:${id}`);
    else if (entry?.validations?.required !== true) findings.push(`form_input_not_required:${id}`);
  }
  return findings;
}
