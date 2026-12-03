/**
 * Whether narrow-screen chrome should unmount its glass for opaque controls.
 *
 * Self-hosted fork decision: ALWAYS opaque. Upstream only falls back to the
 * solid chrome for reduced motion / reduced transparency / increased contrast /
 * forced colors / no backdrop-filter support (ADR 0076); the glass reads as
 * noisy on the phone this deployment targets, so the two implementations in
 * `MobileGlassHeader` / `MobileNavigation` / `MobileActionsBar` keep the solid
 * branch permanently and the package glass never mounts.
 *
 * The hook stays (rather than the call sites being rewritten) because it is the
 * single seam every one of the three bars already consults: flipping this one
 * return restores upstream behaviour, and future forks can turn it into a
 * setting without touching the components.
 */
export function useOpaqueChrome(): boolean {
  return true;
}
