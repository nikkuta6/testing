export class BytecodeView {
  constructor(element) {
    this.element = element;
  }

  load(text) {
    const rows = document.createDocumentFragment();
    for (const instruction of text.split(/\r?\n/)) {
      if (!instruction) continue;
      const row = document.createElement('div');
      row.textContent = instruction;
      rows.append(row);
    }
    this.element.replaceChildren(rows);
    this.current = null;
  }

  highlight(pc, className = 'bc-current') {
    const next = this.element.children[pc];
    if (this.current === next && next?.className === className) return;
    if (this.current) this.current.className = '';
    this.current = next;
    if (next) {
      next.className = className;
      this.reveal();
    }
  }

  reveal() {
    if (!this.current || !this.element.clientHeight) return;
    const pane = this.element.getBoundingClientRect();
    const row = this.current.getBoundingClientRect();
    const top = pane.top + this.element.clientTop;
    const bottom = top + this.element.clientHeight;
    if (row.top < top) this.element.scrollTop += row.top - top;
    else if (row.bottom > bottom) this.element.scrollTop += row.bottom - bottom;
  }
}

export class OutputView {
  constructor(element) {
    this.element = element;
  }

  load(output) {
    this.output = output;
    this.text = document.createTextNode('');
    this.element.replaceChildren(this.text);
  }

  show(count = this.output.length) {
    const previous = this.text.length;
    if (previous === count) return;
    if (count < previous) this.text.deleteData(count, previous - count);
    else this.text.appendData(this.output.slice(previous, count));
    this.element.scrollTop = this.element.scrollHeight;
  }
}

export class GraphicsView {
  constructor(canvas, size) {
    this.canvas = canvas;
    this.size = size;
    this.ctx = canvas.getContext('2d');
  }

  load(commands = []) {
    this.commands = commands;
    this.count = 0;
    this.resize(640, 480);
  }

  clear() {
    this.ctx.save();
    this.ctx.fillStyle = '#ffffff';
    this.ctx.fillRect(0, 0, this.canvas.width, this.canvas.height);
    this.ctx.restore();
  }

  resize(width, height) {
    this.canvas.width = width;
    this.canvas.height = height;
    this.canvas.style.setProperty('--canvas-ratio', String(width / height));
    this.size.textContent = width + ' × ' + height;
    this.clear();
  }

  show(count = this.commands.length, redraw = false) {
    if (redraw || count < this.count) {
      this.resize(640, 480);
      this.count = 0;
    }
    while (this.count < count) this.draw(this.commands[this.count++]);
  }

  draw(command) {
    const a = command.arguments;
    const ctx = this.ctx;
    switch (command.name) {
      case 'canvas': this.resize(a[0], a[1]); break;
      case 'color': ctx.strokeStyle = 'rgb(' + a.join(',') + ')'; break;
      case 'clear': this.clear(); break;
      case 'line':
        ctx.beginPath();
        ctx.moveTo(a[0], a[1]);
        ctx.lineTo(a[2], a[3]);
        ctx.stroke();
        break;
      case 'circle':
        ctx.beginPath();
        ctx.arc(a[0], a[1], a[2], 0, Math.PI * 2);
        ctx.stroke();
        break;
      case 'pixel':
        ctx.fillStyle = 'rgb(' + a.slice(2).join(',') + ')';
        ctx.fillRect(a[0], a[1], 1, 1);
        break;
      case 'rect': ctx.strokeRect(...a); break;
    }
  }
}
