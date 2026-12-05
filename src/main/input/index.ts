import type { InputEvent } from '../../shared/protocol.ts';

export interface Point { x: number; y: number }
export type Button = 0 | 1 | 2;

export interface NativeInput {
  supports(code: string): boolean;
  move(point: Point, held: Button | null): void;
  button(button: Button, down: boolean, point: Point, clicks: number): void;
  wheel(dx: number, dy: number): void;
  key(code: string, down: boolean, heldKeys: ReadonlySet<string>): void;
}

/** Basılı tuşları izler; oturum bitince hiçbiri basılı kalmaz. */
export class InputController {
  private readonly keys = new Set<string>();
  private readonly buttons = new Set<Button>();
  private last: Point = { x: 0, y: 0 };
  private readonly native: NativeInput;
  private readonly mapPoint: (x: number, y: number) => Point;

  constructor(native: NativeInput, mapPoint: (x: number, y: number) => Point) {
    this.native = native;
    this.mapPoint = mapPoint;
  }

  handle(event: InputEvent): void {
    switch (event.k) {
      case 'move':
        this.last = this.mapPoint(event.x, event.y);
        this.native.move(this.last, this.buttons.values().next().value ?? null);
        return;
      case 'button':
        if (!event.down && !this.buttons.has(event.button)) return;
        this.last = this.mapPoint(event.x, event.y);
        if (event.down) this.buttons.add(event.button);
        else this.buttons.delete(event.button);
        this.native.button(event.button, event.down, this.last, event.clicks);
        return;
      case 'wheel':
        this.native.wheel(event.dx, event.dy);
        return;
      case 'key':
        if (!this.native.supports(event.code)) return;
        if (!event.down && !this.keys.has(event.code)) return;
        if (event.down) this.keys.add(event.code);
        else this.keys.delete(event.code);
        this.native.key(event.code, event.down, this.keys);
        return;
      case 'release':
        this.release();
        return;
    }
  }

  release(): void {
    for (const button of [...this.buttons]) {
      this.buttons.delete(button);
      this.native.button(button, false, this.last, 1);
    }
    for (const code of [...this.keys]) {
      this.keys.delete(code);
      this.native.key(code, false, this.keys);
    }
  }
}
