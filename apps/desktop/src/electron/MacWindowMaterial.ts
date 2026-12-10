import type { DesktopWindowMaterial } from "@t3tools/contracts";
import type * as Electron from "electron";

// NSWindowOrderingMode.below with no sibling: under the web contents.
const NS_WINDOW_BELOW = -1n;
// NSViewMaxXMargin | NSViewHeightSizable: held to the left edge at its width, as tall as the window.
const NS_VIEW_LEFT_STRIP = 20n;
const NS_VISUAL_EFFECT_MATERIAL_SIDEBAR = 7n;

interface ObjcRuntime {
  readonly classNamed: (name: string) => bigint;
  readonly send: (target: bigint, selector: string, ...args: ReadonlyArray<bigint>) => bigint;
  readonly sendDoubles: (target: bigint, selector: string, ...args: ReadonlyArray<number>) => void;
}

let runtime: Promise<ObjcRuntime> | undefined;

// Electron has no Liquid Glass API and its vibrancy fills the whole window, which costs far more
// GPU than a strip, so the views are made through the Objective-C runtime. Every call passes only
// pointers, integers and doubles, which Intel and Apple silicon pass the same way: a struct
// argument such as NSRect would not be.
const loadObjcRuntime = (): Promise<ObjcRuntime> =>
  (runtime ??= import("ffi-rs").then(({ DataType, load, open }) => {
    const library = "t3-macos-objc";
    open({ library, path: "/usr/lib/libobjc.A.dylib" });
    const named = (funcName: string, name: string) =>
      load({
        library,
        funcName,
        retType: DataType.BigInt,
        paramsType: [DataType.String],
        paramsValue: [name],
      }) as bigint;
    const message = <Arg extends bigint | number>(
      retType: typeof DataType.BigInt | typeof DataType.Void,
      argType: typeof DataType.BigInt | typeof DataType.Double,
      target: bigint,
      selector: string,
      args: ReadonlyArray<Arg>,
    ) =>
      load({
        library,
        funcName: "objc_msgSend",
        retType,
        paramsType: [DataType.BigInt, DataType.BigInt, ...args.map(() => argType)],
        paramsValue: [target, named("sel_registerName", selector), ...args],
      });
    return {
      classNamed: (name) => named("objc_getClass", name),
      send: (target, selector, ...args) =>
        message(DataType.BigInt, DataType.BigInt, target, selector, args) as bigint,
      sendDoubles: (target, selector, ...args) => {
        message(DataType.Void, DataType.Double, target, selector, args);
      },
    };
  }));

const views = new WeakMap<
  Electron.BrowserWindow,
  { readonly kind: DesktopWindowMaterial; readonly view: bigint }
>();

export const hasMacWindowMaterial = (window: Electron.BrowserWindow) => views.has(window);

/**
 * Draws a material under the left `width` points of the window's web contents, or removes it for
 * `null`. Resolves with what is drawn: the system's blur stands in for Liquid Glass before macOS 26.
 */
export async function setMacWindowMaterial(
  window: Electron.BrowserWindow,
  material: DesktopWindowMaterial | null,
  width: number,
): Promise<DesktopWindowMaterial | null> {
  // No view was ever made, so there is none to remove and no reason to load the runtime.
  if (material === null && runtime === undefined) return null;
  const objc = await loadObjcRuntime();
  if (window.isDestroyed()) return null;

  const glassClass = material === "glass" ? objc.classNamed("NSGlassEffectView") : 0n;
  const kind = material === "glass" && glassClass === 0n ? "vibrancy" : material;
  let view = views.get(window);
  if (view !== undefined && view.kind !== kind) {
    objc.send(view.view, "removeFromSuperview");
    views.delete(window);
    view = undefined;
  }
  if (kind === null) return null;

  if (view === undefined) {
    const effectClass = kind === "glass" ? glassClass : objc.classNamed("NSVisualEffectView");
    view = { kind, view: objc.send(objc.send(effectClass, "alloc"), "init") };
    // Glass rounds its corners by default, which would notch the window's edge.
    if (kind === "glass") objc.sendDoubles(view.view, "setCornerRadius:", 0);
    else objc.send(view.view, "setMaterial:", NS_VISUAL_EFFECT_MATERIAL_SIDEBAR);
    objc.send(view.view, "setAutoresizingMask:", NS_VIEW_LEFT_STRIP);
    objc.send(
      window.getNativeWindowHandle().readBigUInt64LE(0),
      "addSubview:positioned:relativeTo:",
      view.view,
      NS_WINDOW_BELOW,
      0n,
    );
    // The content view now owns it.
    objc.send(view.view, "release");
    views.set(window, view);
  }
  objc.sendDoubles(view.view, "setFrameSize:", width, window.getContentSize()[1] ?? 0);
  return kind;
}
