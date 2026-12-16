export as namespace PathRig;
export const version: string;
export type Id = string;
export type Point = [number, number];
export type Matrix = [number, number, number, number, number, number];
export type Hex = `#${string}`;
export type Paint = Hex | {
  type: "linear" | "radial";
  coords: [number, number, number, number] | [number, number, number, number, number, number];
  stops: Array<[number, Hex]>;
};
export interface VectorPath {
  id: Id; group?: string; op: string; xy: number[]; paint: Paint;
  alpha?: number; matrix?: Matrix; width?: number; mask?: boolean; clips?: Id[];
  [annotation: string]: unknown;
}
export interface Parameter {
  label?: string; min: number; max: number; default: number; hidden?: boolean;
}
export type Signal = {
  id: Id; inputs: Id[]; weights?: number[]; offset?: number; min?: number; max?: number;
} & (
  | {op: "sum" | "product"}
  | {op: "spring" | "lag"; frequency: number; damping: number}
);
export type Channel = "xy" | "matrix" | "alpha" | "gradient" | "tint";
export type Delta = [path: Id, channel: Channel, delta: number[], first?: number, unit?: number];
export interface Binding {input: Id; gain?: number | Id; keys: Array<[value: number, deltas: Delta[]]>}
export interface Bend {
  targets: Id[]; x: Id; y: Id; origin: Point; tip: Point; scale: Point; cross?: number;
}
export interface Rotation {targets: Id[]; input: Id; pivot: Point; degrees: number}
export interface Clip {
  label?: string; durationMs: number; easing?: "linear" | "smooth";
  tracks: Record<Id, Array<[timeMs: number, value: number]>>;
}
export interface Bundle {
  version: 1; name?: string;
  art: {width: number; height: number; paths: VectorPath[]};
  rig: {
    parameters: Record<Id, Parameter>;
    normalize?: Id[][]; signals?: Signal[]; bindings?: Binding[]; bends?: Bend[]; rotations?: Rotation[];
  };
  clips?: Record<Id, Clip>;
}
export interface State {
  clip: Id | null; time: number; playing: boolean;
  /** Contains the resolved parameters, including signal outputs. */
  parameters: Record<Id, number>;
}
export interface Description {
  name?: string; width: number; height: number; paths: number;
  parameters: Array<Parameter & {id: Id}>;
  clips: Array<{id: Id; label?: string; durationMs: number}>;
}
export interface Actor {
  set(values: Record<Id, number>, options?: {keepClip?: boolean; dynamic?: boolean}): this;
  reset(): this;
  play(name: Id, options?: {loop?: boolean}): this;
  seek(name: Id, ms?: number): this;
  update(dtMs: number): this;
  draw(ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D, options?: {
    Path?: typeof Path2D; view?: [x: number, y: number, width: number, height: number]; clear?: boolean
  }): this;
  describe(): Description;
  state(): State;
  pathAt(id: Id): {id: Id; op: string; xy: number[]; matrix: Matrix; alpha: number; gradient?: number[]; colors: number[]};
}
export function load(bundle: Bundle): Actor;
