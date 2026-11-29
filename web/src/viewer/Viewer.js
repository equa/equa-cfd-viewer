import * as THREE from 'three'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import { LineMaterial } from 'three/examples/jsm/lines/LineMaterial.js'
import { LineSegments2 } from 'three/examples/jsm/lines/LineSegments2.js'
import { LineSegmentsGeometry } from 'three/examples/jsm/lines/LineSegmentsGeometry.js'
import { ViewHelper } from 'three/examples/jsm/helpers/ViewHelper.js'
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js'
import { FRAG, FRAG_LINE, VERT, VERT_GLYPH, VERT_LINE } from './shaders.js'
import { buildTubeGeometry } from './tube.js'
import { makeGroundGrid } from './groundGrid.js'
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js'
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js'
import { GTAOPass } from 'three/examples/jsm/postprocessing/GTAOPass.js'
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js'
import { Pass } from 'three/examples/jsm/postprocessing/Pass.js'
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js'

/*
 * The pixels. Everything above this file is React and knows no three.js;
 * everything in it is three.js and knows no CFD.
 *
 * That boundary is deliberate and worth keeping: it is what would let
 * react-three-fiber replace this class without touching a single control, and
 * it is what keeps the measured hot path (decode straight into BufferAttributes,
 * shared uniform objects mutated in place) out of a React reconciler. React
 * never owns a THREE object; it calls methods here.
 */

// Per-part draw order, low first. Transparency here is unsorted (no depth
// peeling, no OIT), so putting the big translucent shell last is what stops it
// erasing what is inside it.
const RENDER_ORDER = {
  geometry: 0, slice: 1, iso: 2, stream: 3, glyph: 4, boundary: 5,
}

const AXES = ['x', 'y', 'z']

/* One arrow along +X, length 1, in vtkArrowSource's proportions (tip 0.35
 * long, radius 0.1; shaft radius 0.03) so the arrows look as they did. */
function arrowGeometry() {
  const shaft = new THREE.CylinderGeometry(0.03, 0.03, 0.65, 12)
  shaft.translate(0, 0.325, 0)
  const tip = new THREE.ConeGeometry(0.1, 0.35, 12)
  tip.translate(0, 0.825, 0)
  const arrow = mergeGeometries([shaft, tip])
  arrow.rotateZ(-Math.PI / 2)
  shaft.dispose()
  tip.dispose()
  return arrow
}

export class Viewer {
  constructor(container) {
    this.container = container
    this.renderer = new THREE.WebGLRenderer({
      antialias: true,
      // Needed for toDataURL() to see anything: without it the colour buffer is
      // undefined after the frame is presented, and a screenshot comes back
      // blank on some drivers even when rendered in the same tick.
      preserveDrawingBuffer: true,
    })
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2))
    // Straight-through colour: the LUT bytes are the same matplotlib samples
    // VTK writes into its transfer function, so any output conversion would make
    // the two renderers disagree on colour for no reason.
    this.renderer.outputColorSpace = THREE.LinearSRGBColorSpace
    container.appendChild(this.renderer.domElement)

    this.scene = new THREE.Scene()
    this.camera = new THREE.PerspectiveCamera(45, 1, 0.01, 1e6)
    // Z is up in CFD, and OrbitControls *is* a turntable: it orbits the target
    // while maintaining `object.up`, so azimuth spins about world +Z and the
    // horizon never rolls. Two traps. `camera.up` must be set BEFORE
    // constructing the controls -- the constructor bakes it into a quaternion
    // and never re-reads it -- and the start position must be off-axis, since
    // sitting on the pole leaves azimuth undefined.
    this.camera.up.set(0, 0, 1)
    this.camera.position.set(3, -3, 2)
    this.controls = new OrbitControls(this.camera, this.renderer.domElement)
    this.controls.enableDamping = true
    this.controls.dampingFactor = 0.12
    // Wheel, dolly and key handlers call update() themselves, so the tick's
    // update() sees no motion; 'change' catches every camera move.
    this.controls.addEventListener('change', () => { this._dirty = true })
    // three.js defaults to middle=dolly, right=pan; VTK (so ParaView, so the
    // Trame app) is middle=pan, right=dolly. Match what people already use.
    this.controls.mouseButtons = {
      LEFT: THREE.MOUSE.ROTATE,
      MIDDLE: THREE.MOUSE.PAN,
      RIGHT: THREE.MOUSE.DOLLY,
    }

    this.lut = new THREE.DataTexture(new Uint8Array(256 * 4), 256, 1, THREE.RGBAFormat)
    this.lut.minFilter = THREE.LinearFilter
    this.lut.magFilter = THREE.LinearFilter
    this.lut.wrapS = THREE.ClampToEdgeWrapping
    this.lut.wrapT = THREE.ClampToEdgeWrapping
    // uLut, uRange and uBands are shared *objects*, so a colour-map or range
    // change is one assignment for the whole scene. Opacity, the opacity ramp
    // and lighting are per material: the shell fades while the slice stays
    // solid, and the slice is drawn unlit.
    this.shared = {
      uLut: { value: this.lut },
      uRange: { value: new THREE.Vector2(0, 1) },
      uBands: { value: 0 },
      // Streamline comets. The PHASE is accumulated on the CPU rather than
      // derived from a raw clock: `uTime * speed` would drift out of float32
      // precision inside fract() over a long session, and changing the speed
      // would make the pattern jump. Advancing and wrapping a phase does
      // neither. Everything else about the animation is per-fragment.
      uCometPhase: { value: 0 },
      // Tuned by sweeping against the demo case (see CLAUDE.md): the head has
      // to read as a discrete object on a clearly dimmed path, and at a wider
      // period with a sharper tail it degenerates into sparse dots.
      uCometPeriod: { value: 0.4 },
      uCometTail: { value: 12 },
      uCometDim: { value: 0.16 },
      ...this._roomEnvironment(),
      uNormalOut: { value: 0 },
    }
    // travel-units per second. One unit is the median streamline's whole
    // transport time, so ~0.35 crosses a typical line in about three seconds.
    this.comets = { on: false, speed: 0.35 }
    // Streamlines as tubes, built here rather than on the server. `radius` is a
    // uniform (see the vertex shader), so only `on` and `sides` ever rebuild.
    this.tubes = { on: false, radius: 0.02, sides: 8 }
    this._streamLines = null   // the decoded LINE part, kept so tubes can be
                               // rebuilt without another fetch
    this.lighting = {
      ambient: 0.35, diffuse: 0.65, lightKit: true,
      present: false, roughness: 0.35, specular: 1, ao: true, env: 'room', envIntensity: 0.6,
    }
    this._applyEnv()
    this.grid = makeGroundGrid()
    this.scene.add(this.grid)
    this._buildComposer()
    this.meshes = new Map()      // part name -> Mesh | LineSegments
    this.edges = new Map()       // part name -> LineSegments of mesh edges
    this.styles = new Map()      // part name -> { opacity, cull, ... }
    this.bounds = null
    this.light = false           // light theme?
    this.frames = 0
    this.fps = 0

    // three.js's own axes gizmo, drawn in a corner viewport after the scene.
    this.axes = new ViewHelper(this.camera, this.renderer.domElement)
    this.axes.location = { top: 12, right: 12, bottom: null, left: null }
    this.axes.setLabels('X', 'Y', 'Z')
    this._buildOutline()
    this.setTheme(false)
    this._resize()
    this._observer = new ResizeObserver(() => this._resize())
    this._observer.observe(container)
    this._redrawOnCalls()
    this._tick()
  }

  /* Render on demand: a frame is drawn only when the picture can have
   * changed. Every state change goes through a public method, so each call
   * marks the view dirty; read-only ones are listed to keep it idle. */
  _redrawOnCalls() {
    const readOnly = new Set([
      'constructor', 'dispose', 'stats', 'has', 'canAnimateStreams', 'grab', 'screenshot',
      'comet_state', 'partInfo', 'streamSpans', 'camera_state',
    ])
    this._dirty = true
    for (const name of Object.getOwnPropertyNames(Viewer.prototype)) {
      if (name.startsWith('_') || readOnly.has(name)) continue
      const call = this[name]
      this[name] = (...args) => {
        this._dirty = true
        return call.apply(this, args)
      }
    }
  }

  dispose() {
    this._observer?.disconnect()
    this._disposeAll()
    this.controls.dispose()
    this.axes.dispose()
    this.renderer.dispose()
    this.renderer.domElement.remove()
  }

  // -- frame loop -------------------------------------------------------

  _resize() {
    const { clientWidth: w, clientHeight: h } = this.container
    if (!w || !h) return
    this.renderer.setSize(w, h, false)
    this.composer?.setPixelRatio(this.renderer.getPixelRatio())
    this.composer?.setSize(w, h)
    for (const mesh of this.meshes.values()) {
      if (mesh.material.isLineMaterial) mesh.material.resolution.set(w, h)
    }
    this.camera.aspect = w / h
    this.camera.updateProjectionMatrix()
    this._dirty = true
  }

  _tick() {
    this._raf = requestAnimationFrame(() => this._tick())
    const now = performance.now()
    const dt = this._lastFrame ? Math.min((now - this._lastFrame) / 1000, 0.1) : 0
    this._lastFrame = now
    if (this.comets.on) {
      // Wrapped to one period so the value stays small no matter how long the
      // tab has been open; fract() makes the wrap invisible. dt is clamped so a
      // backgrounded tab does not teleport every comet on return.
      const period = this.shared.uCometPeriod.value
      this.shared.uCometPhase.value = (this.shared.uCometPhase.value + dt * this.comets.speed) % period
    }
    this.controls.update()
    if (!(this.comets.on || this._dirty)) return
    this._dirty = false
    this._draw()
    // fps is the drawing rate: idle ticks count neither frames nor time.
    this.frames += 1
    this._busy = (this._busy ?? 0) + dt
    if (this._busy >= 0.5) {
      this.fps = Math.round(this.frames / this._busy)
      this.frames = 0
      this._busy = 0
    }
  }

  stats() {
    const r = this.drawn ?? { triangles: 0, calls: 0 }
    return { fps: this.fps, triangles: r.triangles, calls: r.calls }
  }

  // -- materials --------------------------------------------------------

  _material(mode, { unlit = false, hasScalar = true } = {}) {
    const uniforms = {
      ...this.shared,
      uOpacity: { value: 1 },
      uOpacityMap: { value: 0 },
      uAmbient: { value: unlit ? 1 : this.lighting.ambient },
      uDiffuse: { value: unlit ? 0 : this._diffuse() },
      uPresent: { value: !unlit && this.lighting.present ? 1 : 0 },
      uRoughness: { value: this.lighting.roughness },
      uSpecular: { value: this.lighting.specular },
      // Per material, not shared: only the streamlines animate. Everything
      // else keeps it at 0, where the shader is an exact no-op.
      uComets: { value: 0 },
      // Likewise: only a client-built tube displaces along its normal.
      uTubeRadius: { value: 0 },
    }
    // Colouring uniforms are shared by both flavours now: streamlines and
    // arrows can be drawn in a solid colour just as the shell can.
    // uHasScalar records whether the geometry actually carries scalars -- the
    // opacity ramp is gated on it, or a scalar-less part would vanish.
    Object.assign(uniforms, {
      uColored: { value: 1 },
      uFlat: { value: new THREE.Color(0.72, 0.75, 0.80) },
      uHasScalar: { value: hasScalar ? 1 : 0 },
    })
    if (mode === 'glyphs') {
      Object.assign(uniforms, {
        uGlyphSize: { value: 1 },
        uGlyphRef: { value: 1 },
        uScaleBy: { value: 0 },
      })
    }
    if (mode === 'lines') {
      return new THREE.ShaderMaterial({
        uniforms, vertexShader: VERT_LINE, fragmentShader: FRAG_LINE,
      })
    }
    return new THREE.ShaderMaterial({
      uniforms,
      vertexShader: mode === 'glyphs' ? VERT_GLYPH : VERT,
      fragmentShader: FRAG,
      side: THREE.DoubleSide,
    })
  }

  /* A part with no scalars (the building geometry) has nothing to look up, so
   * it gets a plain neutral colour -- light lines on a dark background and
   * vice versa, the same inversion pipeline.set_theme does server-side.
   * LineSegments2, not LineSegments: WebGL caps gl.lineWidth at 1 px. */
  _neutralLines(part) {
    const position = part.attributes.position.array
    const index = part.index
    const pairs = new Float32Array(index.length * 3)
    for (let i = 0; i < index.length; i++) {
      const v = index[i] * 3
      pairs[i * 3] = position[v]
      pairs[i * 3 + 1] = position[v + 1]
      pairs[i * 3 + 2] = position[v + 2]
    }
    const geometry = new LineSegmentsGeometry().setPositions(pairs)
    const { clientWidth: w, clientHeight: h } = this.container
    const material = new LineMaterial({
      color: this._neutralColour(), linewidth: 1, transparent: true,
    })
    material.resolution.set(w || 1, h || 1)
    return new LineSegments2(geometry, material)
  }

  _neutralColour() { return this.light ? 0x3a4048 : 0xd9dceb }

  _diffuse() { return this.lighting.lightKit ? this.lighting.diffuse : 0 }

  // -- parts ------------------------------------------------------------

  /* Replace only the parts in this payload, keep the rest.
   *
   * This is what makes the cut-plane slider cheap: a release refetches `slice`
   * (tens of kB) and the 15 MB boundary already on the GPU is untouched. The
   * Trame path re-executes and re-serialises the whole filter graph instead,
   * because its unit of work is the scene, not the part. */
  setParts({ header, parts }, { visible = {}, styles = {} } = {}) {
    for (const part of parts) {
      if (part.name === 'stream' && part.mode === 'lines') {
        // Remember the lines themselves. Tubes are derived from these, so
        // toggling representation later costs no request at all.
        this._streamLines = part
      }
      this._removePart(part.name)
      if (part.mode === 'points') {
        this._addGlyphs(part, visible, styles)
        continue
      }
      const geometry = new THREE.BufferGeometry()
      for (const [name, attr] of Object.entries(part.attributes)) {
        geometry.setAttribute(name, new THREE.BufferAttribute(attr.array, attr.components))
      }
      geometry.setIndex(new THREE.BufferAttribute(part.index, 1))

      // Tubes are this part drawn differently, not a different part.
      if (part.name === 'stream' && this.tubes.on && part.mode === 'lines') {
        this._addStreamTube(part, visible, styles)
        continue
      }
      const scalars = 'scalar' in part.attributes
      let object
      if (part.mode === 'lines' && !scalars) {
        geometry.dispose()
        object = this._neutralLines(part)
      } else if (part.mode === 'lines') {
        object = new THREE.LineSegments(geometry, this._material('lines', { hasScalar: true }))
      } else {
        // A cut plane is read quantitatively against the colour bar, so shading
        // it only corrupts the reading -- ambient 1.0 is flat colour, the same
        // call the Trame app makes with slice_actor.LightingOff(). It matters
        // most with bands on, where a lit band is no longer one colour.
        object = new THREE.Mesh(geometry, this._material('triangles', {
          unlit: part.name === 'slice',
          hasScalar: scalars,
        }))
      }
      object.name = part.name
      object.renderOrder = RENDER_ORDER[part.name] ?? 1
      object.visible = visible[part.name] !== false
      this.meshes.set(part.name, object)
      this.scene.add(object)
      if (part.edges?.length && object.isMesh) this._addEdges(object, part.edges)
      this.setStyle(part.name, styles[part.name] || this.styles.get(part.name) || {})
    }
    // A refetched stream part is a new material, so re-apply the animation.
    this._applyComets()
    if (header?.range) this.setRange(header.range[0], header.range[1])
    return header
  }

  /* Arrows: one arrow mesh instanced over the anchors the server sent. */
  _addGlyphs(part, visible = {}, styles = {}) {
    const arrow = arrowGeometry()
    const geometry = new THREE.InstancedBufferGeometry()
    geometry.setIndex(arrow.getIndex())
    geometry.setAttribute('position', arrow.getAttribute('position'))
    geometry.setAttribute('normal', arrow.getAttribute('normal'))
    const { position, vector, scalar } = part.attributes
    geometry.setAttribute('offset', new THREE.InstancedBufferAttribute(position.array, 3))
    geometry.setAttribute('vector', new THREE.InstancedBufferAttribute(vector.array, 3))
    if (scalar) geometry.setAttribute('scalar', new THREE.InstancedBufferAttribute(scalar.array, 1))
    geometry.instanceCount = position.array.length / 3
    // The fastest arrow drawn sets full length, as the server did.
    let ref = 0
    const v = vector.array
    for (let i = 0; i < v.length; i += 3) ref = Math.max(ref, Math.hypot(v[i], v[i + 1], v[i + 2]))
    const mesh = new THREE.Mesh(geometry, this._material('glyphs', { hasScalar: !!scalar }))
    mesh.material.uniforms.uGlyphRef.value = Math.max(ref, 1e-12)
    mesh.frustumCulled = false   // its bounds are one arrow's, not the instances'
    mesh.name = part.name
    mesh.renderOrder = RENDER_ORDER[part.name] ?? 1
    mesh.visible = visible[part.name] !== false
    this.meshes.set(part.name, mesh)
    this.scene.add(mesh)
    this.setStyle(part.name, styles[part.name] || this.styles.get(part.name) || {})
  }

  /* Build the streamline tube from the line part and add it to the scene.
   *
   * The geometry is centreline positions plus radial normals; the shader turns
   * that into a tube of `uTubeRadius`. Vertex attributes (scalar, travel) are
   * replicated around each ring, so colouring and the comets behave exactly as
   * they do on the lines. */
  _addStreamTube(part, visible = {}, styles = {}) {
    const positions = part.attributes.position?.array
    const ranges = part.ranges
    if (!positions || !ranges || ranges.length < 2) return false
    const carried = {}
    for (const [name, attr] of Object.entries(part.attributes)) {
      if (name !== 'position') carried[name] = attr.array
    }
    const built = buildTubeGeometry({
      positions, ranges, attributes: carried, sides: this.tubes.sides,
    })
    if (!built) return false

    const geometry = new THREE.BufferGeometry()
    geometry.setAttribute('position', new THREE.BufferAttribute(built.position, 3))
    geometry.setAttribute('normal', new THREE.BufferAttribute(built.normal, 3))
    for (const [name, values] of Object.entries(built.attributes)) {
      geometry.setAttribute(name, new THREE.BufferAttribute(values, 1))
    }
    geometry.setIndex(new THREE.BufferAttribute(built.index, 1))
    // The bounds are computed from the CENTRELINE, so they under-report by the
    // radius and the tube would be culled early when it is only just off
    // screen. Inflate them to match what the shader actually draws.
    geometry.computeBoundingSphere()
    if (geometry.boundingSphere) geometry.boundingSphere.radius += this.tubes.radius

    this._tubeRings = built.rings
    const mesh = new THREE.Mesh(geometry, this._material('triangles', {
      hasScalar: 'scalar' in built.attributes,
    }))
    mesh.material.uniforms.uTubeRadius.value = this.tubes.radius
    mesh.name = 'stream'
    mesh.renderOrder = RENDER_ORDER.stream
    mesh.visible = visible.stream !== false
    this.meshes.set('stream', mesh)
    this.scene.add(mesh)
    this.setStyle('stream', styles.stream || this.styles.get('stream') || {})
    return true
  }

  /* Lines or tubes, built from the same payload. No fetch either way -- which
   * is the point: the server stopped shipping tube geometry because it is ~9x
   * the wire for data the browser can derive. */
  setTubes({ on, radius, sides }) {
    const before = { ...this.tubes }
    this.tubes = {
      on: on ?? this.tubes.on,
      radius: radius ?? this.tubes.radius,
      sides: sides ?? this.tubes.sides,
    }
    const mesh = this.meshes.get('stream')
    // Width alone is a uniform: no rebuild, no reupload.
    if (mesh?.material.uniforms?.uTubeRadius && this.tubes.on) {
      mesh.material.uniforms.uTubeRadius.value = this.tubes.radius
      if (mesh.geometry.boundingSphere) {
        mesh.geometry.computeBoundingSphere()
        mesh.geometry.boundingSphere.radius += this.tubes.radius
      }
    }
    const needsRebuild = before.on !== this.tubes.on || before.sides !== this.tubes.sides
    if (!needsRebuild || !this._streamLines) return
    const visible = { stream: mesh ? mesh.visible : true }
    this._removePart('stream')
    if (this.tubes.on) {
      this._addStreamTube(this._streamLines, visible, {})
    } else {
      this.setParts({ header: {}, parts: [this._streamLines] }, { visible, styles: {} })
    }
    this._applyComets()
  }

  /* Drop a part entirely -- what an eye toggle does when it goes off. The
   * geometry leaves the GPU, so hiding the boundary on a big case gives the
   * memory back rather than just skipping the draw. */
  dropPart(name) { this._removePart(name) }

  /* Drop every part. Used on a case switch: the incoming case may legitimately
   * return nothing for a part the outgoing one had (no building OBJ, an empty
   * isosurface), and without this that stale geometry would sit in the new
   * case's scene looking like real data. */
  dropAll() { this._disposeAll() }

  _removePart(name) {
    const mesh = this.meshes.get(name)
    if (mesh) {
      this.scene.remove(mesh)
      mesh.geometry.dispose()
      mesh.material.dispose()
      this.meshes.delete(name)
    }
    this._removeEdges(name)
  }

  _removeEdges(name) {
    const edge = this.edges.get(name)
    if (edge) {
      this.scene.remove(edge)
      edge.geometry.dispose()
      edge.material.dispose()
      this.edges.delete(name)
    }
  }

  _disposeAll() {
    for (const name of [...this.meshes.keys()]) this._removePart(name)
  }

  has(name) { return this.meshes.has(name) }

  setVisible(name, on) {
    const mesh = this.meshes.get(name)
    if (mesh) mesh.visible = on
    const edge = this.edges.get(name)
    if (edge) edge.visible = on
  }

  /* Per-part appearance: all GPU state, no refetch.
   *
   * `cull` renders back faces only -- the same trick as the Trame app's "cull
   * near walls" (VTK FrontfaceCulling), and the reason you can see into a room
   * without making its walls transparent. */
  setStyle(name, style) {
    const merged = {
      opacity: 1, opacityMap: false, cull: false, colored: true, solid: null,
      ...(this.styles.get(name) || {}), ...style,
    }
    this.styles.set(name, merged)
    const mesh = this.meshes.get(name)
    if (!mesh) return
    const u = mesh.material.uniforms
    if (u?.uOpacity) u.uOpacity.value = merged.opacity
    else mesh.material.opacity = merged.opacity
    // "Colour by field" off = a flat solid colour. A uniform, not a material
    // swap: the Trame app turns the mapper's ScalarVisibility off, which here
    // would mean rebuilding the material.
    if (u?.uColored) u.uColored.value = merged.colored ? 1 : 0
    if (u?.uOpacityMap) u.uOpacityMap.value = merged.opacityMap ? 1 : 0
    if (u?.uFlat && merged.solid) u.uFlat.value.set(merged.solid)
    else if (!u?.uFlat && merged.solid && mesh.material.color) {
      mesh.material.color.set(merged.solid)   // the neutral line material
    }
    if (u?.uGlyphSize) {
      // The server's old scale: 3.5 % of the domain diagonal at size 1.
      const [x0, x1, y0, y1, z0, z1] = this.bounds || [0, 1, 0, 1, 0, 1]
      const diagonal = Math.hypot(x1 - x0, y1 - y0, z1 - z0) || 1
      u.uGlyphSize.value = 0.035 * diagonal * (merged.size ?? 1)
      u.uScaleBy.value = merged.scaleBy ? 1 : 0
    }
    if (mesh.material.isLineMaterial) mesh.material.linewidth = merged.width ?? 1
    else if (mesh.isMesh) mesh.material.side = merged.cull ? THREE.BackSide : THREE.DoubleSide
    this._applyBlending(mesh)
  }

  /* The cell edges the server sent, drawn on the mesh's own positions. Only
   * the server can tell a cell edge from the diagonal of a split quad: both
   * are coplanar, so EdgesGeometry drops the whole grid on a flat wall. */
  _addEdges(mesh, edges) {
    const geometry = new THREE.BufferGeometry()
    geometry.setAttribute('position', mesh.geometry.getAttribute('position'))
    geometry.setIndex(new THREE.BufferAttribute(edges, 1))
    const edge = new THREE.LineSegments(
      geometry,
      new THREE.LineBasicMaterial({ color: this.light ? 0x9aa1ad : 0x40464f }),
    )
    // Pushes the faces back so the coplanar edges win the depth test.
    mesh.material.polygonOffset = true
    mesh.material.polygonOffsetFactor = 1
    mesh.material.polygonOffsetUnits = 1
    edge.name = `${mesh.name}-edges`
    edge.renderOrder = (RENDER_ORDER[mesh.name] ?? 1) + 0.5
    edge.visible = mesh.visible
    this.edges.set(mesh.name, edge)
    this.scene.add(edge)
  }

  /* A material only respects alpha when `transparent` is set, and a
   * half-transparent fragment that writes depth hides what is behind it. Every
   * opacity change, every new mesh and the opacity-map toggle all have to run
   * through here, or transparency silently does nothing. */
  _applyBlending(mesh) {
    const opacity = mesh.material.uniforms?.uOpacity?.value ?? mesh.material.opacity ?? 1
    const animating = (mesh.material.uniforms?.uComets?.value ?? 0) > 0.5
    const ramp = (mesh.material.uniforms?.uOpacityMap?.value ?? 0) > 0.5
    const solid = opacity >= 0.999 && !ramp && !animating
    mesh.material.transparent = !solid
    mesh.material.depthWrite = solid
    mesh.material.needsUpdate = true
  }

  // -- colour -----------------------------------------------------------

  setRange(lo, hi) { this.shared.uRange.value.set(lo, hi) }

  /* 0 (or 1) = smooth ramp, N = N discrete bands. One uniform for the whole
   * scene: instant, no geometry, no LUT rebuild, no round trip. */
  setBands(n) { this.shared.uBands.value = Number(n) || 0 }

  /* Comets riding the streamlines: pure GPU state, no refetch.
   *
   * `travel` has to be present for this to mean anything -- without it three.js
   * supplies 0 for every vertex and the whole line would pulse in unison, which
   * looks like a bug. So the flag is gated on the attribute, and only the stream
   * part is ever animated. */
  setComets({ on, speed, period, tail, dim }) {
    this.comets = {
      on: on ?? this.comets.on,
      speed: speed ?? this.comets.speed,
    }
    if (period !== undefined) this.shared.uCometPeriod.value = period
    if (tail !== undefined) this.shared.uCometTail.value = tail
    if (dim !== undefined) this.shared.uCometDim.value = dim
    this._applyComets()
  }

  _applyComets() {
    const mesh = this.meshes.get('stream')
    if (!mesh?.material.uniforms?.uComets) return
    const hasTravel = !!mesh.geometry.getAttribute('travel')
    mesh.material.uniforms.uComets.value = (this.comets.on && hasTravel) ? 1 : 0
    // Animating modulates alpha, so the material has to blend even when its
    // opacity is 1 -- otherwise the dimming between comets does nothing.
    this._applyBlending(mesh)
  }

  /* True when the streamlines actually carry travel time, i.e. when the
   * animation has something real to ride. The UI disables its control
   * otherwise rather than offering a toggle that does nothing. */
  canAnimateStreams() {
    return !!this.meshes.get('stream')?.geometry.getAttribute('travel')
  }

  setLut(rgb) {
    const data = this.lut.image.data
    for (let i = 0; i < 256; i += 1) {
      data[i * 4 + 0] = rgb[i * 3 + 0]
      data[i * 4 + 1] = rgb[i * 3 + 1]
      data[i * 4 + 2] = rgb[i * 3 + 2]
      data[i * 4 + 3] = 255
    }
    this.lut.needsUpdate = true
  }

  setLighting(lighting) {
    this.lighting = { ...this.lighting, ...lighting }
    this._applyEnv()
    for (const [name, mesh] of this.meshes) {
      const u = mesh.material.uniforms
      if (!u?.uAmbient) continue
      if (name === 'slice') continue  // stays unlit -- see _material()
      u.uAmbient.value = this.lighting.ambient
      u.uDiffuse.value = this._diffuse()
      if (u.uPresent) {
        u.uPresent.value = this.lighting.present ? 1 : 0
        u.uRoughness.value = this.lighting.roughness
        u.uSpecular.value = this.lighting.specular
      }
    }
  }

  _roomEnvironment() {
    const pmrem = new THREE.PMREMGenerator(this.renderer)
    const texture = pmrem.fromScene(new RoomEnvironment(), 0.04).texture
    pmrem.dispose()
    const lod = Math.max((texture.mipmaps?.length ?? 1) - 1, 0)
    return {
      uEnvMap: { value: texture },
      uEnvLod: { value: lod },
      uEnvMix: { value: 1 },
      uEnvIntensity: { value: 0.6 },
    }
  }

  _applyEnv() {
    this.shared.uEnvMix.value = this.lighting.env === 'room' ? 1 : 0
    this.shared.uEnvIntensity.value = this.lighting.envIntensity
  }

  setGrid(on) { this.grid.visible = !!on }

  /* Ambient occlusion for presentation mode. GTAO's normal pass would draw
   * fat lines, glyph instances, see-through parts and the grid as solid
   * garbage, so those are hidden for that pass only. */
  _buildComposer() {
    this.composer = new EffectComposer(this.renderer)
    const surfaces = new RenderPass(this.scene, this.camera)
    const drawSurfaces = surfaces.render.bind(surfaces)
    surfaces.render = (...args) => this._withOnly((o) => !this._isOverlay(o), () => drawSurfaces(...args))
    this.composer.addPass(surfaces)
    this.gtao = new GTAOPass(this.scene, this.camera, 1, 1)
    this.gtao.blendIntensity = 1
    const normalPass = this.gtao._renderOverride.bind(this.gtao)
    const normalMats = new Map()
    const normalFor = (side) => {
      if (!normalMats.has(side)) {
        normalMats.set(side, Object.assign(this.gtao.normalMaterial.clone(), { side }))
      }
      return normalMats.get(side)
    }
    const lineNormals = new WeakMap()
    const lineNormal = (m) => {
      if (!lineNormals.has(m)) {
        const c = m.clone()
        c.color.setRGB(0.5, 0.5, 1)
        c.vertexColors = false
        c.transparent = false
        c.opacity = 1
        lineNormals.set(m, c)
      }
      const c = lineNormals.get(m)
      c.linewidth = m.linewidth
      c.resolution.copy(m.resolution)
      return c
    }
    this.gtao._renderOverride = (renderer, override, ...rest) => {
      if (override !== this.gtao.normalMaterial) return normalPass(renderer, override, ...rest)
      // Our own shaders write their normal (uNormalOut), so tubes keep their
      // displacement and glyphs their instancing, and occlude where drawn.
      // Other meshes swap in a normal material with their own side (a culled
      // boundary draws back faces only); the grid and see-through parts sit out.
      // Streamlines, arrows and lines are included, so they cast contact
      // shadows: a first try that may be too much. To stop it, hide
      // `this._isOverlay(o)` here too; _overlayPass keeps them undarkened anyway.
      const hidden = []
      const swapped = []
      this.scene.traverse((o) => {
        if (!o.visible || o === this.scene || o.isGroup) return
        const opaque = (o.material?.uniforms?.uOpacity?.value ?? o.material?.opacity ?? 1) >= 0.99
        if (o === this.grid || !opaque) {
          o.visible = false
          hidden.push(o)
        } else if (o.material.uniforms?.uNormalOut) {
          // drawn as is
        } else if (o.material.isLineMaterial) {
          swapped.push([o, o.material])
          o.material = lineNormal(o.material)
        } else if (o.isMesh && !o.geometry?.isInstancedBufferGeometry) {
          swapped.push([o, o.material])
          o.material = normalFor(o.material.side)
        } else {
          o.visible = false
          hidden.push(o)
        }
      })
      this.shared.uNormalOut.value = 1
      const [target, clearColor, clearAlpha] = rest
      const color = renderer.getClearColor(new THREE.Color())
      const alpha = renderer.getClearAlpha()
      const autoClear = renderer.autoClear
      renderer.setRenderTarget(target)
      renderer.autoClear = false
      renderer.setClearColor(clearColor)
      renderer.setClearAlpha(clearAlpha || 0)
      renderer.clear()
      renderer.render(this.scene, this.camera)
      renderer.autoClear = autoClear
      renderer.setClearColor(color)
      renderer.setClearAlpha(alpha)
      this.shared.uNormalOut.value = 0
      for (const o of hidden) o.visible = true
      for (const [o, m] of swapped) o.material = m
    }
    this.composer.addPass(this.gtao)
    this.composer.addPass(this._overlayPass())
    this.composer.addPass(new OutputPass())
  }

  /* Lines, streamlines and arrows: they cast occlusion onto the surfaces but
   * are drawn after it, so it never darkens them. */
  _isOverlay(o) {
    if (o.isLine || o.isLineSegments || o.isLineSegments2) return true
    for (const name of ['stream', 'glyph']) {
      if (this.meshes.get(name) === o) return true
    }
    return false
  }

  /* Hides every drawable that `keep` rejects while `draw` runs. */
  _withOnly(keep, draw) {
    const hidden = []
    this.scene.traverse((o) => {
      if (o.visible && o !== this.scene && !o.isGroup && !keep(o)) {
        o.visible = false
        hidden.push(o)
      }
    })
    try { draw() } finally { for (const o of hidden) o.visible = true }
  }

  /* The occluded image has no depth, so the opaque surfaces are laid down
   * again depth-only before the overlays draw onto it. */
  _overlayPass() {
    const depthOnly = new Map()
    const depthFor = (side) => {
      if (!depthOnly.has(side)) depthOnly.set(side, new THREE.MeshBasicMaterial({ colorWrite: false, side }))
      return depthOnly.get(side)
    }
    const pass = new Pass()
    pass.needsSwap = false
    pass.render = (renderer, writeBuffer, readBuffer) => {
      const background = this.scene.background
      const autoClear = renderer.autoClear
      this.scene.background = null
      renderer.autoClear = false
      renderer.setRenderTarget(readBuffer)
      renderer.clearDepth()
      const swapped = []
      this._withOnly((o) => o.isMesh && !this._isOverlay(o) && o !== this.grid
        && (o.material?.uniforms?.uOpacity?.value ?? 1) >= 0.99, () => {
        this.scene.traverse((o) => {
          if (!o.visible || !o.isMesh || o === this.scene) return
          swapped.push([o, o.material])
          o.material = depthFor(o.material.side)
        })
        renderer.render(this.scene, this.camera)
        for (const [o, m] of swapped) o.material = m
      })
      this._withOnly((o) => this._isOverlay(o), () => renderer.render(this.scene, this.camera))
      renderer.autoClear = autoClear
      this.scene.background = background
    }
    return pass
  }

  /* GTAO reads depth, so near/far must hug the case: the default 0.01..1e6
   * leaves no depth precision at room scale. */
  _fitClip() {
    const [x0, x1, y0, y1, z0, z1] = this.bounds || [0, 1, 0, 1, 0, 1]
    const diag = Math.hypot(x1 - x0, y1 - y0, z1 - z0) || 1
    const far = Math.max(diag * 20, 200)
    const near = diag * 0.002
    if (this.camera.far !== far || this.camera.near !== near) {
      this.camera.near = near
      this.camera.far = far
      this.camera.updateProjectionMatrix()
      this.gtao.updateGtaoMaterial({ radius: diag * 0.3, distanceExponent: 2, thickness: diag * 0.1, scale: 1.5 })
    }
  }

  /* The 3D viewport is not CSS, so the theme has to reach the renderer: the
   * background, and the neutral geometry line colour inverted (light lines on
   * dark, dark on light). Field-coloured parts need no change. */
  setTheme(light) {
    this.light = !!light
    this.scene.background = new THREE.Color(light ? 0xf2f3f5 : 0x16181d)
    // @equa/ui's --border and --muted-foreground, as SceneGrid uses.
    this.grid.userData.setColors(light ? 0xd8dadf : 0x2d2f34, light ? 0x737373 : 0xa1a1a1)
    for (const [name, mesh] of this.meshes) {
      if ((!mesh.material.uniforms || mesh.material.isLineMaterial) && mesh.material.color) {
        mesh.material.color.setHex(this._neutralColour())
      }
      const edge = this.edges.get(name)
      if (edge) edge.material.color.setHex(light ? 0x9aa1ad : 0x40464f)
    }
  }

  // -- the red cut-plane outline ----------------------------------------

  /*
   * The frame that previews the cut while the position slider is dragged.
   *
   * Here it is thirty lines of ordinary three.js: a rectangle spanning the two
   * non-normal axes, moved along the normal by setting `position`. Worth
   * recording what this replaces -- in the Trame path the same feature needed a
   * declarative vtk.js child injected into the view's context, mounted ONLY
   * during a drag because the client renderer is transiently null after a view
   * rebuild and the library's onMounted has no null guard. None of that exists
   * here: there is one renderer, it is ours, and the outline is just an object
   * in the scene.
   */
  _buildOutline() {
    const geometry = new THREE.BufferGeometry()
    geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(12), 3))
    geometry.setIndex([0, 1, 1, 2, 2, 3, 3, 0])
    this.outline = new THREE.LineSegments(
      geometry,
      new THREE.LineBasicMaterial({ color: 0xe63333 }),
    )
    this.outline.name = 'plane-outline'
    this.outline.renderOrder = 10
    this.outline.visible = false
    this.outline.frustumCulled = false
    this.scene.add(this.outline)
  }

  /* Corners for the current normal: a rectangle over the full domain in the two
   * non-normal axes, at coordinate 0 on the normal -- `position` supplies the
   * coordinate as the slider moves, so a drag touches nothing but a Vector3. */
  setOutlineAxis(axis, bounds = this.bounds) {
    if (!bounds) return
    const ai = AXES.indexOf(axis)
    const others = [0, 1, 2].filter((i) => i !== ai)
    const span = others.map((i) => [bounds[2 * i], bounds[2 * i + 1]])
    const positions = this.outline.geometry.attributes.position.array
    const corners = [[0, 0], [1, 0], [1, 1], [0, 1]]
    corners.forEach(([u, v], k) => {
      const corner = [0, 0, 0]
      corner[others[0]] = span[0][u]
      corner[others[1]] = span[1][v]
      positions.set(corner, k * 3)
    })
    this.outline.geometry.attributes.position.needsUpdate = true
    this.outline.geometry.computeBoundingSphere()
    this._outlineAxis = axis
  }

  moveOutline(coord) {
    const ai = AXES.indexOf(this._outlineAxis || 'z')
    const at = [0, 0, 0]
    at[ai] = coord
    this.outline.position.set(...at)
  }

  showOutline(on) { this.outline.visible = !!on }

  // -- camera -----------------------------------------------------------

  frameAll(bounds) {
    this.bounds = bounds
    if (this.meshes.has('glyph')) this.setStyle('glyph', {})
    const [x0, x1, y0, y1, z0, z1] = bounds
    const centre = new THREE.Vector3((x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2)
    const diagonal = Math.hypot(x1 - x0, y1 - y0, z1 - z0) || 1
    this.controls.target.copy(centre)
    this.camera.near = diagonal / 1000
    this.camera.far = diagonal * 100
    // Front-right and slightly above, in a Z-up world: the standard CFD
    // three-quarter view, and well clear of the pole.
    this.camera.position.copy(centre).add(
      new THREE.Vector3(1, -1, 0.6).normalize().multiplyScalar(diagonal * 1.6),
    )
    this.camera.updateProjectionMatrix()
    this.controls.update()
  }

  /* Look along a named axis, or the iso three-quarter view. Z is up -- these are
   * building rooms -- so every view keeps +Z up except the top/bottom pair,
   * where it cannot be and falls back to +Y. Camera only: no round trip, where
   * the Trame path had to set the server camera and then push it to the client
   * (and reset_camera alone silently did nothing, which is why its view buttons
   * appeared broken for a while). */
  setView(direction) {
    if (!this.bounds) return
    const [x0, x1, y0, y1, z0, z1] = this.bounds
    const centre = new THREE.Vector3((x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2)
    const diagonal = Math.hypot(x1 - x0, y1 - y0, z1 - z0) || 1
    let offset
    let up = new THREE.Vector3(0, 0, 1)
    if (direction === 'iso') {
      offset = new THREE.Vector3(1, -1, 0.6).normalize()
    } else {
      const sign = direction.startsWith('-') ? -1 : 1
      const axis = direction.slice(-1)
      const vec = [0, 0, 0]
      vec[AXES.indexOf(axis)] = sign
      offset = new THREE.Vector3(...vec)
      if (axis === 'z') up = new THREE.Vector3(0, 1, 0)
    }
    this.camera.up.copy(up)
    // OrbitControls caches `up` as a quaternion at construction, so a view that
    // changes it has to hand the controls the new one explicitly.
    this.controls.object.up.copy(up)
    this.controls.target.copy(centre)
    this.camera.position.copy(centre).add(offset.multiplyScalar(diagonal * 1.6))
    this.camera.updateProjectionMatrix()
    this.controls.update()
  }

  /* Centre of rotation from a point under the cursor (ParaView's F).
   *
   * A raycast against what is already on the GPU: no picker, no server, no
   * round trip. The Trame path had to ship display coordinates to Python, run a
   * vtkCellPicker against an offscreen window resized to match the client
   * canvas, reposition the camera and push it back -- because vtk.js orbits the
   * focal point and the geometry lived on the server. Here the geometry is
   * local, so this is four lines and instant. */
  pickCentre(clientX, clientY) {
    const rect = this.renderer.domElement.getBoundingClientRect()
    if (!rect.width || !rect.height) return false
    const ndc = new THREE.Vector2(
      ((clientX - rect.left) / rect.width) * 2 - 1,
      -((clientY - rect.top) / rect.height) * 2 + 1,
    )
    const raycaster = new THREE.Raycaster()
    raycaster.setFromCamera(ndc, this.camera)
    const targets = [...this.meshes.values()].filter((m) => m.visible)
    const hit = raycaster.intersectObjects(targets, false)[0]
    if (!hit) return false
    // Slide the camera so the picked point lands at screen centre, preserving
    // view direction and distance: the scene pans, it does not tilt or zoom.
    const shift = hit.point.clone().sub(this.controls.target)
    this.controls.target.add(shift)
    this.camera.position.add(shift)
    this.controls.update()
    return true
  }

  // -- output -----------------------------------------------------------

  /* Render and read the canvas in the same tick. With preserveDrawingBuffer the
   * colour buffer survives the present, so this is reliable rather than
   * driver-dependent. */
  _draw() {
    this.grid.userData.follow(this.camera)
    if (this.lighting.present && this.lighting.ao) {
      this._fitClip()
      this.composer.render()
    } else {
      this.renderer.render(this.scene, this.camera)
    }
    // Copied before the gizmo's render resets the renderer's counts.
    const { triangles, calls } = this.renderer.info.render
    this.drawn = { triangles, calls }
    // A GL clear ignores the viewport: left on, it would wipe the scene.
    this.renderer.autoClear = false
    this.axes.render(this.renderer)
    this.renderer.autoClear = true
  }

  screenshot() {
    // Scene only: the axes gizmo, like the legend, is screen furniture.
    this.renderer.render(this.scene, this.camera)
    return this.renderer.domElement.toDataURL('image/png')
  }

  /* Test hook (tests/check_client.py): how many distinct colours are actually
   * in the GL back buffer. A page screenshot cannot answer that -- the HUD, the
   * legend and the busy overlay all sit on top of the canvas, so an empty scene
   * screenshots as a colourful one. Counted here rather than shipping the pixels
   * out through evaluate(), which would be megabytes of JSON per call. */
  grab() {
    const gl = this.renderer.getContext()
    this.renderer.render(this.scene, this.camera)
    const w = gl.drawingBufferWidth
    const h = gl.drawingBufferHeight
    const pixels = new Uint8Array(w * h * 4)
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, pixels)
    const seen = new Set()
    // Reference the background by READING A CORNER PIXEL, not by asking the
    // scene for its colour: Color.getHex() colour-manages its output, so it does
    // not match the framebuffer bytes -- a check built on it read 0% both ways
    // and looked green. A check that cannot fail is worse than no check.
    const clear = (pixels[0] << 16) | (pixels[1] << 8) | pixels[2]
    let background = 0
    for (let i = 0; i < pixels.length; i += 4) {
      const rgb = (pixels[i] << 16) | (pixels[i + 1] << 8) | pixels[i + 2]
      seen.add(rgb)
      if (rgb === clear) background += 1
    }
    return { colours: seen.size, background: background / (w * h), width: w, height: h }
  }

  /* Test hook (tests/check_client.py): the streamline animation's actual state
   * on the GPU. Worth exposing because the failure mode is visual and subtle --
   * if `travel` never reaches the shader every line pulses in unison, which
   * looks like a slightly odd animation rather than like a bug. */
  comet_state() {
    const mesh = this.meshes.get('stream')
    const attr = mesh?.geometry.getAttribute('travel')
    const u = mesh?.material.uniforms || {}
    let lo = 0
    let hi = 0
    if (attr) {
      lo = Infinity
      hi = -Infinity
      for (let i = 0; i < attr.count; i += 1) {
        const v = attr.getX(i)
        if (v < lo) lo = v
        if (v > hi) hi = v
      }
    }
    return {
      hasStream: !!mesh,
      hasTravel: !!attr,
      travelMin: attr ? lo : null,
      travelMax: attr ? hi : null,
      uComets: u.uComets?.value ?? null,
      phase: u.uCometPhase?.value ?? null,
      period: u.uCometPeriod?.value ?? null,
      tail: u.uCometTail?.value ?? null,
      dim: u.uCometDim?.value ?? null,
      transparent: mesh?.material.transparent ?? null,
    }
  }

  /* Test hook: shape facts about one part's geometry on the GPU. Used to prove
   * "true cell values" really de-indexes the mesh -- flat per-cell colour is
   * only possible when no vertex is shared, i.e. 3 vertices per triangle. */
  partInfo(name) {
    const mesh = this.meshes.get(name)
    if (!mesh) return null
    const index = mesh.geometry.getIndex()
    const lines = mesh.isLineSegments || mesh.isLineSegments2
    // Lines carry 2 indices per primitive, triangles 3 -- dividing by 3
    // regardless reported nonsense for the streamline part. A LineSegments2
    // is one instance per segment, so its index describes a quad, not the data.
    // So is an arrow: primitives are then the arrows, not their triangles.
    const instanced = mesh.geometry.isInstancedBufferGeometry
    const glyphs = instanced && !lines
    const prims = instanced
      ? mesh.geometry.instanceCount
      : (index ? index.count / (lines ? 2 : 3) : 0)
    const verts = mesh.isLineSegments2
      ? 2 * prims
      : (mesh.geometry.getAttribute('position')?.count ?? 0)
    return {
      mode: lines ? 'lines' : (glyphs ? 'glyphs' : 'triangles'),
      vertices: verts,
      triangles: (lines || glyphs) ? 0 : prims,
      primitives: prims,
      verticesPerTriangle: (!lines && !glyphs && prims)
        ? Number((verts / prims).toFixed(2)) : null,
      colored: mesh.material.uniforms?.uColored?.value ?? null,
      hasScalar: mesh.material.uniforms?.uHasScalar?.value ?? null,
      lineWidth: mesh.material.isLineMaterial ? mesh.material.linewidth : null,
      opacityMap: mesh.material.uniforms?.uOpacityMap?.value ?? null,
      edges: (this.edges.get(name)?.geometry.index.count ?? 0) / 2,
      glyphSize: mesh.material.uniforms?.uGlyphSize?.value ?? null,
      scaleBy: mesh.material.uniforms?.uScaleBy?.value ?? null,
    }
  }

  /* Test hook: the longest step along a streamline, in the lines and in the
   * tube built from them.
   *
   * This is the guard against SPURIOUS CONNECTIONS, which counts alone cannot
   * catch. A tube that wrongly bridges two polylines -- as it did while the
   * wire shipped only polyline starts and the client inferred the lengths --
   * draws a straight run from the end of one line to a stray point, which shows
   * up here and nowhere else. The two maxima should agree: the tube is the same
   * centreline, so its longest step is the lines' longest step. */
  streamSpans() {
    const lines = this._streamLines
    if (!lines) return null
    const lp = lines.attributes.position?.array
    const idx = lines.index
    let lineMax = 0
    for (let i = 0; i < idx.length; i += 2) {
      const a = idx[i] * 3
      const b = idx[i + 1] * 3
      const d = Math.hypot(lp[b] - lp[a], lp[b + 1] - lp[a + 1], lp[b + 2] - lp[a + 2])
      if (d > lineMax) lineMax = d
    }
    let tubeMax = 0
    const mesh = this.meshes.get('stream')
    const rings = this._tubeRings
    if (mesh?.isMesh && rings) {
      const tp = mesh.geometry.getAttribute('position').array
      const sides = this.tubes.sides
      for (let r = 0; r < rings.length; r += 2) {
        const base = rings[r]
        const count = rings[r + 1]
        for (let i = 0; i < count - 1; i += 1) {
          const a = (base + i) * sides * 3
          const b = (base + i + 1) * sides * 3
          const d = Math.hypot(tp[b] - tp[a], tp[b + 1] - tp[a + 1], tp[b + 2] - tp[a + 2])
          if (d > tubeMax) tubeMax = d
        }
      }
    }
    const [x0, x1, y0, y1, z0, z1] = this.bounds || [0, 1, 0, 1, 0, 1]
    return {
      lineMax,
      tubeMax,
      domain: Math.hypot(x1 - x0, y1 - y0, z1 - z0) || 1,
      polylines: rings ? rings.length / 2 : 0,
    }
  }

  camera_state() {
    return {
      position: this.camera.position.toArray(),
      target: this.controls.target.toArray(),
      up: this.camera.up.toArray(),
      fov: this.camera.fov,
    }
  }

  /* A saved camera (openspec scenes-and-cameras A5). Damping keeps easing an
   * orbit after release, so the leftover motion is flushed first; otherwise it
   * would carry on from the restored view. */
  set_camera({ position, target, up, fov }) {
    this.controls.enableDamping = false
    this.controls.update()
    this.camera.up.fromArray(up)
    this.controls.object.up.fromArray(up)
    this.controls.target.fromArray(target)
    this.camera.position.fromArray(position)
    this.camera.fov = fov
    this.camera.updateProjectionMatrix()
    this.controls.update()
    this.controls.enableDamping = true
  }
}
