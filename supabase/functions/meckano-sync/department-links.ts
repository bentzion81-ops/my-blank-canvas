export type DepartmentLinkAction = "create" | "promote" | "keep";

// Meckano's department is the employee's workplace. An existing open link to
// that client that lost its primary flag (the employee was moved away and then
// back in Meckano) must become primary again, or hours keep going to the old client.
export function departmentLinkAction(existing: { is_primary: boolean | null } | null | undefined): DepartmentLinkAction {
  if (!existing) return "create";
  return existing.is_primary === true ? "keep" : "promote";
}
