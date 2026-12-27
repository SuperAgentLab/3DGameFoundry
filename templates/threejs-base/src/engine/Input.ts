const PREVENT_DEFAULT = new Set(['Space', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Tab']);

/** 键盘使用 KeyboardEvent.code（KeyW、Space、ArrowUp…），与键盘布局无关，自动化测试也按 code 发送按键。 */
export class Input {
  private readonly down = new Set<string>();
  private readonly pressed = new Set<string>();
  private readonly released = new Set<string>();
  readonly mouse = {
    x: 0,
    y: 0,
    /** 本帧鼠标移动量（像素） */
    dx: 0,
    dy: 0,
    buttons: new Set<number>(),
    clicked: false,
  };

  constructor(target: Window, canvas: HTMLElement) {
    target.addEventListener('keydown', (e) => {
      if (PREVENT_DEFAULT.has(e.code)) e.preventDefault();
      if (!e.repeat) this.pressed.add(e.code);
      this.down.add(e.code);
    });
    target.addEventListener('keyup', (e) => {
      this.down.delete(e.code);
      this.released.add(e.code);
    });
    target.addEventListener('blur', () => this.down.clear());
    target.addEventListener('mousemove', (e) => {
      this.mouse.x = e.clientX;
      this.mouse.y = e.clientY;
      this.mouse.dx += e.movementX;
      this.mouse.dy += e.movementY;
    });
    canvas.addEventListener('mousedown', (e) => {
      this.mouse.buttons.add(e.button);
      this.mouse.clicked = true;
    });
    target.addEventListener('mouseup', (e) => this.mouse.buttons.delete(e.button));
  }

  isDown(code: string): boolean {
    return this.down.has(code);
  }

  /** 本帧刚按下 */
  wasPressed(code: string): boolean {
    return this.pressed.has(code);
  }

  wasReleased(code: string): boolean {
    return this.released.has(code);
  }

  anyDown(codes: string[]): boolean {
    return codes.some((c) => this.down.has(c));
  }

  anyPressed(): boolean {
    return this.pressed.size > 0;
  }

  /** 返回 -1..1，例如 axis(['KeyA'], ['KeyD']) */
  axis(negative: string[], positive: string[]): number {
    return (this.anyDown(positive) ? 1 : 0) - (this.anyDown(negative) ? 1 : 0);
  }

  endFrame() {
    this.pressed.clear();
    this.released.clear();
    this.mouse.dx = 0;
    this.mouse.dy = 0;
    this.mouse.clicked = false;
  }
}
