import { describe, expect, it } from "vitest";
import { departmentLinkAction } from "../../supabase/functions/meckano-sync/department-links";

describe("Meckano department link", () => {
  it("creates a link when the employee has none to the department's client", () => {
    expect(departmentLinkAction(null)).toBe("create");
  });
  it("makes an existing non-primary link primary again when Meckano moves the employee back", () => {
    expect(departmentLinkAction({ is_primary: false })).toBe("promote");
  });
  it("leaves an existing primary link alone", () => {
    expect(departmentLinkAction({ is_primary: true })).toBe("keep");
  });
});
