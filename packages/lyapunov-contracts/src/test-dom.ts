/** React 19 jsdom 原生事件派发助手（替代在 React 19 移除的 react-dom/test-utils Simulate）。 */
export const Simulate = {
  click(element: Element): void {
    element.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
  },
  change(element: Element, init?: { target?: { value?: string; checked?: boolean } }): void {
    const win = element.ownerDocument?.defaultView ?? globalThis
    if (init?.target && 'value' in init.target && init.target.value !== undefined) {
      const proto = element.tagName === 'TEXTAREA'
        ? win.HTMLTextAreaElement.prototype
        : element.tagName === 'SELECT'
          ? win.HTMLSelectElement.prototype
          : win.HTMLInputElement.prototype
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
      if (setter) setter.call(element, init.target.value)
      else (element as HTMLInputElement).value = init.target.value
    }
    if (init?.target && 'checked' in init.target && init.target.checked !== undefined) {
      const setter = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, 'checked')?.set
      if (setter) setter.call(element, init.target.checked)
      else (element as HTMLInputElement).checked = init.target.checked
    }
    const tracker = (element as unknown as { _valueTracker?: { setValue(v: string): void; getValue?(): string } })._valueTracker
    if (tracker) tracker.setValue('__react19_simulate_prev__')
    element.dispatchEvent(new win.Event('input', { bubbles: true }))
    element.dispatchEvent(new win.Event('change', { bubbles: true }))
    // When react-dom is imported before jsdom initializes window/document, React's input event support check caches false;
    // invoke the attached __reactProps$ onChange handler directly if the element didn't react to DOM events.
    const propsKey = Object.keys(element).find(k => k.startsWith('__reactProps$'))
    const reactProps = propsKey ? (element as unknown as Record<string, { onChange?: (e: unknown) => void }>)[propsKey] : undefined
    if (typeof reactProps?.onChange === 'function' && tracker?.getValue?.() === '__react19_simulate_prev__') {
      reactProps.onChange({ target: element, currentTarget: element, preventDefault() {}, stopPropagation() {} })
    }
  },
  blur(element: Element): void {
    const win = element.ownerDocument?.defaultView ?? globalThis
    element.dispatchEvent(new win.FocusEvent('blur', { bubbles: false }))
    element.dispatchEvent(new win.FocusEvent('focusout', { bubbles: true }))
  },
  pointerDown(element: Element, init?: PointerEventInit): void {
    const win = element.ownerDocument?.defaultView ?? globalThis
    const EventCtor = (win as unknown as { PointerEvent?: typeof MouseEvent }).PointerEvent ?? win.MouseEvent
    const event = new EventCtor('pointerdown', { bubbles: true, cancelable: true, ...init })
    if (init?.pointerId !== undefined && !('pointerId' in event)) Object.defineProperty(event, 'pointerId', { value: init.pointerId })
    element.dispatchEvent(event)
  },
  pointerUp(element: Element, init?: PointerEventInit): void {
    const win = element.ownerDocument?.defaultView ?? globalThis
    const EventCtor = (win as unknown as { PointerEvent?: typeof MouseEvent }).PointerEvent ?? win.MouseEvent
    const event = new EventCtor('pointerup', { bubbles: true, cancelable: true, ...init })
    if (init?.pointerId !== undefined && !('pointerId' in event)) Object.defineProperty(event, 'pointerId', { value: init.pointerId })
    element.dispatchEvent(event)
  },
}
