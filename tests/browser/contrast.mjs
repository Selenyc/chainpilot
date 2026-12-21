// Measure solid CSS surfaces, including color-mix(), translucent fills, and
// grouped opacity. Canvas uses the same sRGB color parser as the renderer.
export function samplePaint(element, part) {
  if (!element.getClientRects().length) throw new Error('Sample is hidden: ' + element.outerHTML.slice(0, 100))
  const style = getComputedStyle(element)
  const border = part === 'border'
  const outline = part === 'focus'
  const placeholder = part === 'placeholder'
  const text = placeholder ? getComputedStyle(element, '::placeholder') : style
  if (border && !parseFloat(style.borderTopWidth)) throw new Error('No visible border')
  if (outline && (!element.matches(':focus-visible') || style.outlineStyle === 'none' ||
    parseFloat(style.outlineWidth) < 2)) throw new Error('No keyboard focus ring')

  function render(ink, outside = false) {
    let layer
    let opacity = 1
    for (let node = element; node; node = node.parentElement) {
      const css = getComputedStyle(node)
      const canvas = document.createElement('canvas')
      canvas.width = canvas.height = 1
      const ctx = canvas.getContext('2d')
      if (node !== element || !outside) {
        if (css.backgroundImage !== 'none') throw new Error('Non-solid surface needs a pixel sample')
        ctx.fillStyle = css.backgroundColor
        ctx.fillRect(0, 0, 1, 1)
      }
      if (layer) {
        ctx.globalAlpha = opacity
        ctx.drawImage(layer, 0, 0)
      } else if (ink) {
        ctx.globalAlpha = placeholder ? Number(text.opacity) : 1
        ctx.fillStyle = ink
        ctx.fillRect(0, 0, 1, 1)
      }
      layer = canvas
      opacity = Number(css.opacity)
    }
    const [r, g, b, a] = layer.getContext('2d').getImageData(0, 0, 1, 1).data
    if (a !== 255) throw new Error('Missing opaque backdrop')
    return [r, g, b]
  }
  const external = part === 'thumb' || (outline && parseFloat(style.outlineOffset) >= 0)
  const overlapsEdge = outline && !external && parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset) > 0
  const color = part === 'thumb' ? style.backgroundColor
    : border ? style.borderTopColor : outline ? style.outlineColor : text.color
  return {
    color: render(color, external || (border && style.backgroundClip !== 'border-box')),
    background: render(null, external),
    ...((border || overlapsEdge) && { outside: render(null, true) }),
  }
}

export function contrast(foreground, background) {
  const luminance = rgb => {
    const values = rgb.map(value => value / 255).map(value =>
      value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4)
    return values[0] * 0.2126 + values[1] * 0.7152 + values[2] * 0.0722
  }
  const a = luminance(foreground)
  const b = luminance(background)
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
}
