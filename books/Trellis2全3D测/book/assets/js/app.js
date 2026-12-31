


(function() {
    // [DEBUG] 控制台历史缓存，便于离线排查被帧序列刷屏挤掉的关键日志
    window.__logs = [];
    const _pl = console.log, _pw = console.warn, _pe = console.error;
    console.log = (...a) => { window.__logs.push(['log', a.map(x => String(x)).join(' ')]); _pl(...a); };
    console.warn = (...a) => { window.__logs.push(['warn', a.map(x => String(x)).join(' ')]); _pw(...a); };
    console.error = (...a) => { window.__logs.push(['error', a.map(x => String(x)).join(' ')]); _pe(...a); };
    let renderer, loader;

    // [LIGHT-LAB] 真实厚度网格受光材质：保留内嵌原画贴图，emissive 归零，金属度 0、高粗糙
    function buildLitStandard(map) {
        return new THREE.MeshStandardMaterial({
            map: map, transparent: true, alphaTest: 0.15,
            roughness: 0.9, metalness: 0, side: THREE.DoubleSide,
            emissive: new THREE.Color(0x000000)
        });
    }
    // 深度材质按贴图 alpha 裁透明压平面，避免整幅网格投出整片/矩形错影
    function buildLitDepth(map) {
        return new THREE.MeshDepthMaterial({
            map: map, alphaTest: 0.15,
            depthPacking: THREE.RGBADepthPacking
        });
    }

    let pages = [];
    let frameViews = [];
    let currentIdx = 0;
    let viewMode = 'paging'; // 'paging' or 'scrolling'
    let coverDismissed = false;

    // 底部台词栏 + 按钮行在竖屏/横屏占用的高度（px）；整幅视频取景在其上方可用区内，画面主体不被底栏压住
    const BOTTOM_RESERVE = 156;
    // 整幅路线：画布可用区尺寸（扣除底部台词/按钮栏），取景与相机 aspect 都按它算，不用整窗
    function usableRect() {
        const w = window.innerWidth;
        const h = Math.max(240, window.innerHeight - BOTTOM_RESERVE);
        return { w, h, aspect: w / h };
    }
    // 窄屏触屏（手机/平板）：锁定分页模式，隐藏长卷切换按钮；桌面鼠标(pointer:fine)窄窗不误判
    function isCoarseMobile() {
        const coarse = !!(window.matchMedia && window.matchMedia('(pointer:coarse)').matches);
        return coarse && window.innerWidth < 768;
    }
    
    // 5.2 FIX: 视频/图片纹理缓存，防止内存泄漏和重复加载
    const videoCache = new Map();
    const textureCache = new Map();

    // 序列帧并发节流：限制在途动画帧数量，把同域连接留给底图/静态人物贴片与 GLB，
    // 避免动画帧一口气占满浏览器 6 连接，导致首屏静态贴片排队尾部、只剩字幕黑屏。
    const SEQ_MAX_INFLIGHT = 2;
    const seqInFlight = { count: 0, queue: [] };

    function loadSeqFrame(p, i) {
        const url = p.frames[i];
        p.loader.load(url, (tex) => {
            tex.colorSpace = THREE.SRGBColorSpace;
            tex.flipY = p.flipY;
            textureCache.set(url, tex);
            p.textures[i] = tex;
            p.pending.delete(i);
            if (p.currentFrame === i) {
                p.materials.forEach(mat => { mat.map = tex; mat.needsUpdate = true; });
            }
            seqInFlight.count--;
            pumpSeqQueue();
        }, undefined, () => {
            // 失败兜底：释放名额并放行队列，避免单帧 404/网络错误卡死整段节流
            p.pending.delete(i);
            seqInFlight.count--;
            pumpSeqQueue();
        });
    }

    function pumpSeqQueue() {
        while (seqInFlight.queue.length > 0 && seqInFlight.count < SEQ_MAX_INFLIGHT) {
            const job = seqInFlight.queue.shift();
            if (!job || job.p.textures[job.i] || job.p.pending.has(job.i)) continue;
            seqInFlight.count++;
            loadSeqFrame(job.p, job.i);
        }
    }

    const container = document.getElementById('canvas-container');
    const scrollContainer = document.getElementById('vertical-scroll-container');
    const loadingOverlay = document.getElementById('loading-overlay');
    const loadingText = document.getElementById('loading-text');
    const errorOverlay = document.getElementById('error-overlay');
    const pageIndicator = document.getElementById('page-indicator');
    const bookTitle = document.getElementById('book-title');
    const btnToggle = document.getElementById('btn-toggle-mode');
    const coverOverlay = document.getElementById('cover-overlay');
    const coverTitle = document.getElementById('cover-title');
    const coverIntro = document.getElementById('cover-intro');
    const coverThumbs = document.getElementById('cover-thumbs');
    const btnStart = document.getElementById('btn-start');
    
    console.log("[3DComic] Video media module loaded");

    class FrameView {
        constructor(pageData, pageId, index) {
            this.pageData = pageData;
            this.pageId = pageId;
            this.index = index;
            this.loaded = false;
            this.loading = false;
            this.model = null;
            this.placeholder = null;
            this.artBox = null;   // 真实 Art 背景盒（世界坐标），取景自适应用
            this.layoutBox = null; // 分层标定盒（GLB 未就绪时用兜底坐标，取景兜底用）
            this.width = pageData.width || 1920;
            this.height = pageData.height || 1080;
            
            this.scene = new THREE.Scene();
            this.scene.background = new THREE.Color(0x05070a);
            
            // [MODERN_CAMERA] 初始使用占位相机，加载后将被 GLB Camera 替换
            this.camera = new THREE.PerspectiveCamera(45, this.width / this.height, 0.1, 1000);
            
            this.mixer = null;
            this.clock = new THREE.Clock();
            
            const ambientLight = new THREE.AmbientLight(0xffffff, 0.35);
            this.scene.add(ambientLight);

            // 主光：暖白，右前上，开几何投影；方位对齐小样 35°
            const dirLight = new THREE.DirectionalLight(0xfff1dd, 1.15);
            dirLight.position.set(4.6, 6, 6.5);
            dirLight.castShadow = true;
            dirLight.shadow.mapSize.set(2048, 2048);
            dirLight.shadow.camera.left = -3.5;
            dirLight.shadow.camera.right = 3.5;
            dirLight.shadow.camera.top = 3;
            dirLight.shadow.camera.bottom = -2.5;
            dirLight.shadow.camera.near = 1;
            dirLight.shadow.camera.far = 30;
            dirLight.shadow.bias = -0.0005;
            this.scene.add(dirLight);

            // 冷补光：左上，不投影
            const fillLight = new THREE.DirectionalLight(0xdfe8ff, 0.35);
            fillLight.position.set(-5, 3, 4);
            this.scene.add(fillLight);

            this.controls = null;
            // [B2_25D] 2.5D 分层层状态
            this.layerGroup = null;
            this.layerMeshes = [];
            this.bgMesh = null;
            this.branchMeshes = [];
            this.leaves = [];
            this.mists = [];
            this.layerFx = null;
            this.sequencePlayers = [];
            // [BUBBLE] 场景内对话气泡层：标定盒 + 气泡演员表
            this.calib = null;
            this.bubbleGroup = null;
            this.bubbleActors = [];
        }

        async load() {
            if (this.loaded || this.loading) return;
            this.loading = true;
            try {
                const pageRes = await fetch(`pages/${this.pageId}/page.json?t=${Date.now()}`);
                const fullPageData = await pageRes.json();

                this.width = fullPageData.width || this.width;
                this.height = fullPageData.height || this.height;
                // 气泡条带需要按 Blender 场景名过滤；this.pageData 只是 index.json
                // 摘要，没有 scene，所以在这里单独留一份。
                this.blenderScene = fullPageData.scene || null;
                this.dialogue = fullPageData.dialogue || null;

                // load() 异步拿到 dialogue 后，若为本帧则重绘气泡条（修复换页先渲染、旁白丢失）
                try { if (typeof refreshBubblesForCurrentPage === 'function' && frameViews[currentIdx] === this) refreshBubblesForCurrentPage(); } catch (e) {}

                // [FULLFRAME] 整幅合成视频模式：单段整幅 mp4 铺满，跳过 GLB 与分层贴片/序列/影子
                if (fullPageData.fullframe && fullPageData.fullframe.mp4) {
                    this.setupFullFrame(fullPageData.fullframe);
                    this.loaded = true;
                    if (this.placeholder) { this.placeholder.classList.add('active'); this.updatePlaceholderSize(); }
                    return;
                }

                // [B2_25D] 先挂 2.5D 分层（背景/贴片/帧序列），不等 GLB 大块；公网慢时先出原画分层，避免长时间黑屏
                await this.setupLayers();
                // 分层兜底盒就位后立即取景：GLB 未就绪时先按兜底画幅把平面填满，避免初始相机原点近距局部放大成特写
                this.fitView();

                // GLB 后台异步加载：完成后挂模型/相机/动画，并按真实 Art 盒重新标定分层
                if (fullPageData.model && fullPageData.model.glb) {
                    const glbUrl = `pages/${this.pageId}/${fullPageData.model.glb}?t=${Date.now()}`;
                    loader.load(glbUrl, (gltf) => {
                        console.error(`[GLB-OK] ${this.pageId} rootChildren=${gltf.scene ? gltf.scene.children.length : -1}`);
                        this.onModelReady(gltf, fullPageData);
                    }, undefined,
                        (err) => console.error(`[GLB-ERR] ${this.pageId} load failed:`, err && err.message ? err.message : err));
                }

                this.loaded = true;
                if (this.placeholder) {
                    this.placeholder.classList.add('active');
                    this.updatePlaceholderSize();
                }
                console.log(`[VERTICAL] layers ready: ${this.pageId}`);
                window.__stage = 'layers-ready:' + this.pageId;
            } catch (e) {
                console.error(`[FRAME ${this.index}] Load failed:`, e);
            } finally {
                this.loading = false;
            }
        }

        onModelReady(gltf, fullPageData) {
            window.__stage = 'model-ready:' + this.pageId;
            console.error(`[MODEL-READY] ${this.pageId}`);
            if (this.model) this.scene.remove(this.model);
            this.model = gltf.scene;
            this.scene.add(this.model);

            // 纯 GLB 页：隐藏画框/色板/多语言文字/转盘等后台参考物，保留 Art 主画面。
            this.model.traverse((child) => {
                const n = child.name || '';
                if (/^(Wordballoon|Lettering)/.test(n)) { child.visible = false; return; }
                if (!child.isMesh) return;
                if (/^(Border|Materials|Letters_|Turntable)/.test(n)) child.visible = false;
            });

            // 1. 优先绑定相机实例
            this.applyCamera(fullPageData);

            // 2. 诊断相机绑定状态
            if (this.camera) {
                const cp = this.camera.position;
                const cq = this.camera.quaternion;
                console.log(`[CAMERA_AUDIT]`);
                console.log(`  page=${this.pageId}`);
                console.log(`  blenderName=${fullPageData.camera ? fullPageData.camera.blender_camera_name : 'N/A'}`);
                console.log(`  actualName=${this.camera.name}`);
                console.log(`  uuid=${this.camera.uuid}`);
                console.log(`  parent=${this.camera.parent ? this.camera.parent.name : 'null'}`);
                console.log(`  isCamera=true`);
                console.log(`  cameraPosition=${cp.x.toFixed(4)},${cp.y.toFixed(4)},${cp.z.toFixed(4)}`);
                console.log(`  cameraQuaternion=${cq.x.toFixed(4)},${cq.y.toFixed(4)},${cq.z.toFixed(4)},${cq.w.toFixed(4)}`);
            }

            // 3. 诊断控制器状态
            if (this.controls) {
                console.log(`[CONTROLS_AUDIT]`);
                console.log(`  page=${this.pageId}`);
                console.log(`  controlsObjectName=${this.controls.object ? this.controls.object.name : 'null'}`);
                console.log(`  controlsObjectUUID=${this.controls.object ? this.controls.object.uuid : 'null'}`);
                console.log(`  cameraName=${this.camera.name}`);
                console.log(`  sameReference=${this.controls.object === this.camera}`);
            }

            // 4. 播放 GLB 动画，但剔除直接驱动相机节点的位姿轨（旧 3D 场景遗留的相机推拉/缩放 K 帧），
            //    避免画面反复自动放大缩小；转盘/几何自转轨保留播放。
            if (gltf.animations && gltf.animations.length > 0) {
                this.mixer = new THREE.AnimationMixer(this.model);

                gltf.animations.forEach(clip => {
                    const keptTracks = [];
                    const cameraTracks = [];
                    clip.tracks.forEach(track => {
                        const targetName = track.name.split('.')[0];
                        const targetObject = this.model.getObjectByName(targetName);
                        const isCamera = !!(targetObject && targetObject.isCamera);
                        if (isCamera) {
                            cameraTracks.push(track.name);
                        } else {
                            keptTracks.push(track);
                        }
                    });

                    if (cameraTracks.length > 0) {
                        console.log(`[CAMERA_ANIM_SKIP] page=${this.pageId} clip=${clip.name} 跳过相机轨: ${cameraTracks.join(', ')}`);
                    }

                    if (keptTracks.length === 0) {
                        console.log(`[ANIM_NONE] page=${this.pageId} clip=${clip.name} 无保留轨，不播放`);
                        return;
                    }

                    const playClip = keptTracks.length === clip.tracks.length
                        ? clip
                        : new THREE.AnimationClip(clip.name, clip.duration, keptTracks);
                    const action = this.mixer.clipAction(playClip);
                    action.play();
                    console.log(`[ANIM_PLAY] page=${this.pageId} clip=${playClip.name} kept=${keptTracks.length}/${clip.tracks.length}`);
                });
            }

            // Video Media Layer Support
            if (fullPageData.media && Array.isArray(fullPageData.media)) {
                console.log(`[MEDIA-CHECK] ${this.pageId} total media:`, fullPageData.media.length);
                fullPageData.media.forEach((m, i) => {
                    console.log(`[MEDIA-CHECK] ${this.pageId} item ${i}: mesh=${m.mesh_name}, type=${m.type}`);
                    if (m.type === 'sequence') {
                        console.log("[SEQ] DISCOVERED", m);
                        this.setupSequence(m);
                    } else {
                        this.setupVideo(m);
                    }
                });
            }

            // 模型就绪后重跑分层：用真实 Art 盒替换无 GLB 时的兜底坐标
            this.setupLayers().then(() => this.fitView());
            console.log(`[VERTICAL GLB] model ready: ${this.pageId}`);
        }

        updatePlaceholderSize() {
            if (this.placeholder && this.width && this.height) {
                const containerWidth = this.placeholder.clientWidth;
                const targetHeight = (containerWidth * this.height) / this.width;
                this.placeholder.style.height = targetHeight + 'px';
                console.error(`[PHSIZE] ${this.pageId} cw=${containerWidth} w=${this.width} h=${this.height} targetH=${targetHeight.toFixed(1)}`);
            } else {
                console.error(`[PHSIZE] ${this.pageId} SKIP w=${this.width} h=${this.height} ph=${!!this.placeholder}`);
            }
        }

        // [FULLFRAME] 整幅合成视频：单层整幅 mp4 平面铺满整幕，不挂 GLB/分层/序列
        setupFullFrame(ff) {
            const url = `pages/${this.pageId}/${ff.mp4}?t=${Date.now()}`;
            let video = videoCache.get(url);
            if (!video) {
                video = document.createElement('video');
                video.src = url;
                video.loop = ff.loop !== false;
                video.muted = true;
                video.autoplay = true;
                video.playsInline = true;
                video.crossOrigin = 'anonymous';
                video.preload = 'auto';
                video.style.display = 'none';
                document.body.appendChild(video);
                videoCache.set(url, video);
            }
            this.fullFrameVideo = video;
            const tex = new THREE.VideoTexture(video);
            tex.colorSpace = THREE.SRGBColorSpace;
            tex.flipY = true;
            tex.minFilter = THREE.LinearFilter;
            tex.magFilter = THREE.LinearFilter;

            if (!this.layerGroup) {
                this.layerGroup = new THREE.Group();
                this.scene.add(this.layerGroup);
            }
            if (!this.videoMaterials) this.videoMaterials = [];

            const imgW = this.width || 1600;
            const imgH = this.height || 1568;
            const BW = 8;
            const BH = 8 * imgH / imgW;
            const geo = new THREE.PlaneGeometry(BW, BH);
            const mat = new THREE.MeshBasicMaterial({
                map: tex,
                transparent: false,
                side: THREE.DoubleSide,
                depthWrite: false
            });
            const mesh = new THREE.Mesh(geo, mat);
            mesh.position.set(0, 0, -0.8);
            mesh.name = 'FullFrameVideo';
            this.layerGroup.add(mesh);
            this.layerMeshes.push({ mesh: mesh, layer: {} });
            this.videoMaterials.push(mat);
            this.fullFrameMesh = mesh;

            if (this.camera) {
                // 整幅正交朝前：复位相机位置与朝向，清掉 GLB/旧层遗留的俯仰/偏转
                this.camera.position.set(0, 0, 8);
                this.camera.quaternion.set(0, 0, 0, 1);
                this.camera.lookAt(0, 0, 0);
                this.camera.aspect = usableRect().aspect;
                this.camera.updateProjectionMatrix();
            }
            // 整幅单层平面：禁用手势缩放/环视/平移，画面大小固定，不靠手捏放大
            if (this.controls) {
                this.controls.enableZoom = false;
                this.controls.enableRotate = false;
                this.controls.enablePan = false;
                this.controls.target.set(0, 0, 0);
                this.controls.update();
            }
            this.fitFullFrame();
            if (frameViews[currentIdx] === this) {
                video.play().catch(() => {
                    const resume = () => video.play();
                    window.addEventListener('click', resume, { once: true });
                    window.addEventListener('touchstart', resume, { once: true });
                });
            } else {
                // 预载的相邻幕：先暂停，等切到该页再播放
                video.pause();
            }
            console.log(`[FULLFRAME] ${this.pageId} -> ${url}`);
        }

        // [FULLFRAME] 整幅平面在可用区内 contain 完整适配：不裁切主体，黑边留上下/两侧，画面尺寸固定
        fitFullFrame() {
            const m = this.fullFrameMesh;
            if (!m || !this.camera) return;
            const { aspect } = usableRect();
            const fov = this.camera.fov || 45;
            const d = 8 - (-0.8);
            const hh = Math.tan(fov * Math.PI / 360) * d;
            const hw = hh * aspect;
            const BW = 8;
            const BH = m.geometry.parameters.height;
            const s = Math.min(hw / (BW / 2), hh / (BH / 2));
            m.scale.set(s, s, 1);
        }

        // [FULLFRAME] 整幅视频：当前页播放，非当前页暂停（释放后台解码，避免翻过后持续解码累积）
        setFullFrameActive(active) {
            const v = this.fullFrameVideo;
            if (!v) return;
            if (active) {
                if (v.paused) v.play().catch(() => {});
            } else {
                if (!v.paused) v.pause();
            }
        }

        // 按真实 Art 盒把取景适配到视口：Art 盒 contain 填满、四周留少量边距；
        // 不改动 fov 与朝向，只沿视线方向挪相机距离，OrbitControls 手指缩放仍然保留。
        fitView() {
            if (viewMode === 'scrolling') {
                console.error(`[FITVIEW-SKIP] ${this.pageId} scrolling 保留 GLB 原始相机位姿`);
                return;
            }
            if (!this.camera) {
                window.__dbg = { page: this.pageId, noCam: true, w: this.width, h: this.height };
                console.error(`[FITVIEW-SKIP] ${this.pageId} noCam`);
                return;
            }
            const ab = this.artBox || this.layoutBox;
            if (!ab) {
                window.__dbg = { page: this.pageId, noArt: !this.artBox, noLayout: !this.layoutBox, w: this.width, h: this.height };
                console.error(`[FITVIEW-SKIP] ${this.pageId} noArtBox`);
                return;
            }
            const cam = this.camera;
            const fov = (cam.fov || 39.6) * Math.PI / 180;
            // 取景距离按原画横条矩形比计算；scrolling 视口就是该矩形，
            // 不能用可能被整窗竖屏比污染的 camera.aspect，否则竖屏锥塞横条导致错位推远。
            const aspect = (this.width && this.height) ? (this.width / this.height)
                : ((cam.aspect && cam.aspect > 0) ? cam.aspect : 1);
            const margin = 1.12;
            const tan = Math.tan(fov / 2);
            const distV = (ab.bh / 2) / tan;
            const distH = (ab.bw / 2) / (tan * aspect);
            const dist = Math.max(distV, distH) * margin;

            if (this.controls) this.controls.target.set(ab.cx, ab.cy, ab.cz);
            cam.position.set(ab.cx, ab.cy, ab.cz + dist);
            cam.updateProjectionMatrix();
            if (this.controls) {
                this.controls.minDistance = dist * 0.55;
                this.controls.maxDistance = dist * 1.8;
                this.controls.update();
            }
            window.__dbg = {
                page: this.pageId, w: this.width, h: this.height,
                artBox: this.artBox, aspect: cam.aspect, fov: cam.fov,
                pos: [cam.position.x, cam.position.y, cam.position.z],
                tgt: this.controls ? [this.controls.target.x, this.controls.target.y, this.controls.target.z] : null,
                dist: dist
            };
            if (this.placeholder) this.placeholder.dataset.cam = JSON.stringify({ aspect: +cam.aspect.toFixed(3), fov: +cam.fov.toFixed(1), pos: [+cam.position.x.toFixed(2), +cam.position.y.toFixed(2), +cam.position.z.toFixed(2)], dist: +dist.toFixed(2) });
            console.error(`[FITVIEW-OK] ${this.pageId} dist=${dist.toFixed(2)} box=${ab.bw.toFixed(2)}x${ab.bh.toFixed(2)} pos=(${cam.position.x.toFixed(2)},${cam.position.y.toFixed(2)},${cam.position.z.toFixed(2)})`);
        }

        applyCamera(pageData) {
            // [MODERN_CAMERA] 恢复原作者逻辑：直接引用 GLB 内部 Camera 实例
            if (this.model && pageData.camera && pageData.camera.blender_camera_name) {
                const camName = pageData.camera.blender_camera_name;
                const normalizedCamName = camName.replace(/\./g, ''); // 兼容 GLTFLoader 的名称规范化
                let glbCamera = null;
                
                console.log(`[MODERN_CAMERA] Searching for: ${camName} (Normalized: ${normalizedCamName})`);
                
                this.model.traverse(obj => {
                    if (obj.isCamera) {
                        // 兼容严格名称与规范化名称匹配
                        if (obj.name === camName || obj.name === normalizedCamName) {
                            console.log(`[MODERN_CAMERA] Match found: ${obj.name} isCamera: true`);
                            glbCamera = obj;
                        }
                    }
                });
                
                if (glbCamera) {
                    console.log(`[MODERN_CAMERA] Found GLB Camera: ${glbCamera.name}`);
                    // 1. 对象引用赋值
                    this.camera = glbCamera; 
                    // 2. 引用切换，必须更新控制器
                    if (this.controls) {
                        this.controls.object = this.camera;
                    }
                    console.log(`[MODERN_CAMERA] this.camera === glbCamera: ${this.camera === glbCamera}`);
                    return;
                }
            }
            // Fallback: 仅在 GLB 中找不到相机时打印日志并保持占位相机
            if (!this.camera || !this.camera.isCamera) {
                console.warn("[MODERN_CAMERA] GLB camera not found, using fallback");
            }
        }

        setupVideo(media) {
            if (media.type === 'sequence') {
                this.setupSequence(media);
                return;
            }

            // 5.2 FIX: 复用视频实例
            let video = videoCache.get(media.src);
            if (!video) {
                video = document.createElement('video');
                video.src = media.src;
                video.loop = media.loop !== false;
                video.muted = media.muted !== false;
                video.autoplay = media.autoplay !== false;
                video.playsInline = true;
                video.crossOrigin = "anonymous";
                video.style.display = 'none';
                document.body.appendChild(video);
                videoCache.set(media.src, video);
                console.log(`[VIDEO] Created new video instance: ${video.src}`);
            } else {
                console.log(`[VIDEO] Reusing video instance: ${video.src}`);
            }
            
            const texture = new THREE.VideoTexture(video);
            texture.colorSpace = THREE.SRGBColorSpace;
            texture.minFilter = THREE.LinearFilter;
            texture.magFilter = THREE.LinearFilter;
            
            // 5.2 FIX: 彻底修复视频180°倒立问题
            // glTF 导出的模型 UV 坐标系通常要求 flipY = false
            texture.flipY = false; 
            console.log(`[VIDEO] texture orientation: flipY = ${texture.flipY}, mesh = ${media.mesh_name}`);
            
            if (!this.videoMaterials) this.videoMaterials = [];

            this.findTargetMeshes(media.mesh_name, (child) => {
                const materials = Array.isArray(child.material) ? child.material : [child.material];
                materials.forEach(mat => {
                    // 销毁旧纹理，防止 WebGL 报错
                    if (mat.map && mat.map.dispose) mat.map.dispose();
                    
                    mat.map = texture;
                    mat.emissiveMap = texture; 
                    mat.emissive = new THREE.Color(0xffffff);
                    mat.emissiveIntensity = 1.0;
                    mat.transparent = false;
                    mat.needsUpdate = true;
                    this.videoMaterials.push(mat);
                });
            });

            video.onerror = () => {
                console.error(`[VIDEO] ❌ LOAD ERROR: ${video.src}`);
            };

            const startPlay = () => {
                video.play().catch(err => {
                    const forcePlay = () => {
                        video.play();
                        window.removeEventListener('click', forcePlay);
                        window.removeEventListener('touchstart', forcePlay);
                    };
                    window.addEventListener('click', forcePlay);
                    window.addEventListener('touchstart', forcePlay);
                });
            };

            if (video.autoplay) startPlay();
        }

        setupSequence(media) {
            console.log(`[SEQ] SETUP`);
            console.log(`[SEQ] mesh = ${media.mesh_name}`);
            
            if (!this.sequencePlayers) this.sequencePlayers = [];
            
            const frames = Array.isArray(media.frames) ? media.frames : [media.src];
            const fps = Math.max(1, Number(media.fps) || 12);
            
            console.log(`[SEQ] frameCount = ${frames.length}`);
            console.log(`[SEQ] fps = ${fps}`);
            console.log(`[SEQ] frames =`, frames);
            
            const player = {
                media: media,
                frames: frames,
                currentFrame: -1,
                fps: fps,
                startTime: performance.now(),
                textures: new Array(frames.length).fill(null),
                materials: [],
                meshName: media.mesh_name,
                loader: new THREE.TextureLoader(),
                pending: new Set(),
                flipY: false
            };

            this.findTargetMeshes(media.mesh_name, (child) => {
                const materials = Array.isArray(child.material) ? child.material : [child.material];
                materials.forEach(mat => {
                    player.materials.push(mat);
                });
            });

            // 懒加载：首屏只拉第 0 帧先出画，其余帧由主循环切到该帧时按需 ensureSeqFrame 拉取，
            // 避免一上来并发整段（100+ 帧）把底图/主角贴片的连接挤在队列后面。
            const applyFirst = (tex) => {
                tex.colorSpace = THREE.SRGBColorSpace;
                tex.flipY = false;
                player.textures[0] = tex;
                textureCache.set(player.frames[0], tex);
                player.currentFrame = 0;
                player.materials.forEach(mat => {
                    mat.map = tex;
                    mat.needsUpdate = true;
                });
            };
            if (textureCache.has(player.frames[0])) {
                const cached = textureCache.get(player.frames[0]);
                player.textures[0] = cached;
                player.currentFrame = 0;
                player.materials.forEach(mat => { mat.map = cached; mat.needsUpdate = true; });
            } else {
                player.loader.load(player.frames[0], applyFirst);
            }

            this.sequencePlayers.push(player);
        }

        // 按需加载序列帧：切到目标帧而纹理未就绪时拉取；加载完成若仍是当前帧就贴上。
        // 走全局并发节流：在途帧 ≤ SEQ_MAX_INFLIGHT，超出进队，给静态贴片/GLB 让出连接。
        ensureSeqFrame(p, i) {
            if (i < 0 || i >= p.frames.length) return;
            if (p.textures[i] || p.pending.has(i)) return;
            p.pending.add(i);
            if (seqInFlight.count >= SEQ_MAX_INFLIGHT) {
                seqInFlight.queue.push({ p, i });
                return;
            }
            seqInFlight.count++;
            loadSeqFrame(p, i);
        }

        findTargetMeshes(targetName, callback) {
            let foundCount = 0;
            this.model.traverse(child => {
                if (child.isMesh) {
                    let matchType = null;
                    if (child.name === targetName) {
                        matchType = "精确命中";
                    } else if (child.name.startsWith(targetName + ".")) {
                        const suffix = child.name.slice(targetName.length);
                        if (/^\.\d+$/.test(suffix)) {
                            matchType = "后缀容错命中";
                        }
                    }

                    if (matchType) {
                        console.log(`[MEDIA] ✅ ${matchType}: Binding to mesh ${child.name}`);
                        callback(child);
                        foundCount++;
                    }
                }
            });
            
            if (foundCount === 0) {
                console.warn(`[MEDIA] ❌ 完全找不到目标网格: '${targetName}'`);
            }
        }

        // [B2_25D] 读取 pages/<id>/layers.json，按层装配背景/中景/前景/枝叶平面
        async setupLayers() {
            let layerData = null;
            try {
                const res = await fetch(`pages/${this.pageId}/layers.json?t=${Date.now()}`);
                if (!res.ok) return; // 无分层配置：纯 GLB 回退
                layerData = await res.json();
            } catch (e) {
                console.log(`[B2_25D] layers.json 不可用，回退纯 GLB: ${this.pageId}`);
                return;
            }
            const layers = Array.isArray(layerData.layers) ? layerData.layers : [];
            if (!layers.length) return;

            const imgW = layerData.width || this.width || 1600;
            const imgH = layerData.height || this.height || 1232;
            // 分层画幅以 layers.json 为准：回填帧宽高并校正相机/视口 aspect，
            // 避免 page.json 占位 1024×1024 正方形视锥把宽幅原画挤压变形
            this.width = imgW;
            this.height = imgH;
            if (this.camera) { this.camera.aspect = imgW / imgH; this.camera.updateProjectionMatrix(); }
            this.updatePlaceholderSize();
            // 标定基准：以 GLB 内 Art 背景平面的世界盒为准（与 GLB 相机同一坐标系），
            // 分层平面挂到该盒上，避免自定 8 单位坐标系导致人物相对原画门/台阶错位、落地偏移。
            // 真实 Art 盒是唯一空间基准；旧的 8×6.16 仅作识别失败时的兜底，失败必须显式告警。
            let BW = 8, BH = 8 * imgH / imgW, OFF_X = 0, OFF_Y = 0, OFF_Z = -0.8;
            if (this.model) {
                const candidates = [];
                this.model.traverse((o) => {
                    if (!o.isMesh) return;
                    const nm = o.name || '';
                    // 兼容 GLTFLoader 名称规范化：Art.0002 / Art0002 / ArtMesh0 / ArtMesh.0
                    if (/^Art([.\d]|Mesh)/.test(nm)) {
                        o.updateWorldMatrix(true, false);
                        const box = new THREE.Box3().setFromObject(o);
                        if (!box.isEmpty()) candidates.push({ name: nm, box });
                    }
                });
                if (candidates.length) {
                    // 背景 Art 平面通常是 Art 前缀网格里世界盒面积最大的一个
                    candidates.sort((a, b) =>
                        ((b.box.max.x - b.box.min.x) * (b.box.max.y - b.box.min.y)) -
                        ((a.box.max.x - a.box.min.x) * (a.box.max.y - a.box.min.y)));
                    const artBox = candidates[0].box;
                    const c = artBox.getCenter(new THREE.Vector3());
                    BW = artBox.max.x - artBox.min.x;
                    BH = artBox.max.y - artBox.min.y;
                    OFF_X = c.x; OFF_Y = c.y; OFF_Z = artBox.min.z;
                    this.artBox = { bw: BW, bh: BH, cx: OFF_X, cy: OFF_Y, cz: OFF_Z };
                    console.log(`[ART_CALIB] resolved "${candidates[0].name}" box=${BW.toFixed(3)}x${BH.toFixed(3)} center=(${c.x.toFixed(3)},${c.y.toFixed(3)},${OFF_Z.toFixed(3)})`);
                } else {
                    console.error('[ART_CALIB] 未在 GLB 中识别到 Art 背景网格，已回退默认坐标（人物可能错位）；请确认背景网格名以 Art 开头。');
                }
            } else {
                console.error('[ART_CALIB] GLB model 未加载，分层坐标回退默认值。');
            }
            this.layoutBox = { bw: BW, bh: BH, cx: OFF_X, cy: OFF_Y, cz: OFF_Z };
            const px = (v) => OFF_X + (v / imgW - 0.5) * BW;
            const py = (v) => OFF_Y + (0.5 - v / imgH) * BH;
            const bgZ0 = layerData.bgZ == null ? -0.8 : layerData.bgZ;

            // 防御：清除上一轮装配，避免重复 load 导致分层叠加重影
            if (this.layerGroup) {
                this.scene.remove(this.layerGroup);
                this.layerGroup.traverse((c) => { if (c.isMesh && c.geometry) c.geometry.dispose(); });
            }
            this.layerMeshes = [];
            this.sequencePlayers = [];

            this.layerGroup = new THREE.Group();
            this.layerGroup.name = 'B2_25D_Layers';
            this.scene.add(this.layerGroup);

            const texLoader = new THREE.TextureLoader();
            this.bgMesh = null;
            this.branchMeshes = [];
            this.leaves = [];
            this.mists = [];

            // 接地阴影贴片纹理（canvas 径向椭圆，复用历史 v12 做法）
            const makeShadowTex = () => {
                if (this.shadowTex) return this.shadowTex;
                const c = document.createElement('canvas');
                c.width = 256; c.height = 128;
                const ctx = c.getContext('2d');
                const g = ctx.createRadialGradient(128, 64, 8, 128, 64, 120);
                g.addColorStop(0, 'rgba(20,15,9,0.72)');
                g.addColorStop(0.55, 'rgba(20,15,9,0.38)');
                g.addColorStop(1, 'rgba(20,15,9,0)');
                ctx.fillStyle = g;
                ctx.save();
                ctx.scale(1, 0.5);
                ctx.beginPath(); ctx.arc(128, 128, 120, 0, Math.PI * 2); ctx.fill();
                ctx.restore();
                this.shadowTex = new THREE.CanvasTexture(c);
                return this.shadowTex;
            };
            // 雾气精灵纹理
            const makeMistTex = () => {
                const c = document.createElement('canvas');
                c.width = 256; c.height = 256;
                const ctx = c.getContext('2d');
                const g = ctx.createRadialGradient(128, 128, 20, 128, 128, 120);
                g.addColorStop(0, 'rgba(210,215,220,0.55)');
                g.addColorStop(1, 'rgba(210,215,220,0)');
                ctx.fillStyle = g; ctx.fillRect(0, 0, 256, 256);
                return new THREE.CanvasTexture(c);
            };

            layers.forEach((layer, idx) => {
                const src = layer.src;
                const type = layer.type || '';
                const isBg = type === 'background' || layer.id === 'bg';
                const isFoliage = type === 'foliage';
                const bbP = layer.bbox;
                const isPerson = !isBg && !isFoliage && bbP && bbP.length === 4;
                // GLB 厚度网格演员（woman/elder4）：贴片关闭、人物在 scene.glb 里；仅按 bbox 补接地接触影，不建贴片/序列
                const isGlbActor = layer.visible === false && isPerson && (layer.shadowOpacity || 0) > 0;
                if (layer.visible === false && !isGlbActor && type !== 'shadow') return;
                if (!src && !isGlbActor && type !== 'shadow') return;
                const url = `pages/${this.pageId}/${src}?v=75`;
                // [SHADOW_SEQ] 贴身影序列层：整幅透明平面，帧号跟随绑定的人物序列（follow），不建椭圆兜底大圈影
                if (type === 'shadow') {
                    if (layer.visible === false) return;
                    const buildShadow = () => {
                        const sGeo = new THREE.PlaneGeometry(BW, BH);
                        const sMat = new THREE.MeshBasicMaterial({ transparent: true, side: THREE.DoubleSide, depthWrite: false, alphaTest: 0 });
                        const sm = new THREE.Mesh(sGeo, sMat);
                        const relZ = (layer.z || 0) - bgZ0;
                        sm.position.set(OFF_X, OFF_Y, OFF_Z + relZ);
                        sm.renderOrder = idx;
                        sm.name = 'ShadowSeq_' + (layer.id || idx);
                        this.layerGroup.add(sm);
                        if (layer.anim && Number(layer.anim.frames) > 1) {
                            const anim = layer.anim;
                            const fps = Math.max(1, Number(anim.fps) || 8);
                            const dir = anim.dir || ('anim/' + layer.id);
                            const prefix = anim.prefix || 'frame_';
                            const ext = anim.ext || 'png';
                            const frames = [];
                            for (let fi = 0; fi < Number(anim.frames); fi++) {
                                frames.push(`pages/${this.pageId}/${dir}/${prefix}${String(fi).padStart(3, '0')}.${ext}?v=75`);
                            }
                            const player = {
                                follow: layer.follow || null,
                                layerId: layer.id,
                                frames: frames,
                                currentFrame: -1,
                                fps: fps,
                                textures: new Array(frames.length).fill(null),
                                materials: [sMat],
                                loader: new THREE.TextureLoader(),
                                pending: new Set(),
                                flipY: true
                            };
                            const applyFirst = (tex) => {
                                tex.colorSpace = THREE.SRGBColorSpace;
                                tex.flipY = true;
                                textureCache.set(frames[0], tex);
                                player.textures[0] = tex;
                                player.currentFrame = 0;
                                sMat.map = tex;
                                sMat.needsUpdate = true;
                            };
                            if (textureCache.has(frames[0])) {
                                const cached = textureCache.get(frames[0]);
                                player.textures[0] = cached;
                                player.currentFrame = 0;
                                sMat.map = cached;
                                sMat.needsUpdate = true;
                            } else {
                                player.loader.load(frames[0], applyFirst);
                            }
                            this.sequencePlayers.push(player);
                            console.log(`[SHADOW_SEQ] layer=${layer.id} follow=${layer.follow || '-'} frames=${frames.length} dir=${dir}`);
                        }
                    };
                    buildShadow();
                    return;
                }
                if (isPerson) {
                    // 接地阴影贴片：仅静态人物建椭圆兜底大圈；帧序列层走自身 shadow 序列，不建椭圆
                    if (!layer.anim) {
                        const w = (bbP[2] - bbP[0]) / imgW * BW;
                        const shadowW = w * (layer.shadowScale == null ? 0.62 : layer.shadowScale);
                        const shadowH = shadowW * 0.30;
                        const sGeo = new THREE.PlaneGeometry(shadowW, shadowH);
                        const sMat = new THREE.MeshBasicMaterial({
                            map: makeShadowTex(), transparent: true,
                            opacity: layer.shadowOpacity == null ? 0.6 : layer.shadowOpacity,
                            depthWrite: false, side: THREE.DoubleSide
                        });
                        const sm = new THREE.Mesh(sGeo, sMat);
                        const shadowZ = (layer.shadowZ == null ? -0.72 : layer.shadowZ) - bgZ0;
                        sm.position.set(px((bbP[0] + bbP[2]) / 2), py(bbP[3]) - shadowH * 0.12, OFF_Z + shadowZ);
                        sm.renderOrder = -1;
                        sm.name = 'Shadow_' + (layer.id || idx);
                        this.layerGroup.add(sm);
                    }

                    if (isGlbActor) return; // GLB 网格演员只留接地接触影，不建贴片/帧序列

                    // 人物整幅画布贴图平面：贴图已是原画完整宽高(1600x1232)，人物留在原像素位置，
                    // 平面与 Art 盒同宽高、贴图 1:1 铺满，不再按 bbox 居中/缩放/重算位置；
                    // 人物在世界坐标里的位置完全由贴图内像素决定，与底图同一坐标系。
                    // bbox 仅用于接地阴影落点。
                    const pUrl = url;
                    const bb = bbP;
                    const buildPerson = (tex) => {
                        tex.repeat.set(1, 1);
                        tex.offset.set(0, 0);
                        const pGeo = new THREE.PlaneGeometry(BW, BH);
                        const pMat = new THREE.MeshBasicMaterial({
                            map: tex, transparent: true, side: THREE.DoubleSide,
                            depthWrite: false, alphaTest: 0,
                            opacity: layer.opacity == null ? 1 : layer.opacity
                        });
                        const pm = new THREE.Mesh(pGeo, pMat);
                        const relZ = (layer.z || 0) - bgZ0;
                        pm.position.set(OFF_X, OFF_Y, OFF_Z + relZ);
                        pm.renderOrder = idx;
                        pm.name = 'Layer_' + (layer.id || idx);
                        this.layerGroup.add(pm);
                        this.layerMeshes.push({ mesh: pm, layer: layer });

                        // [ANIM_SEQ] 人物贴片挂帧序列：layer.anim={dir,frames,fps,prefix,ext}
                        // 整幅 RGBA 帧与静态贴片同坐标系，复用主循环 sequencePlayers 切帧。
                        if (layer.anim && Number(layer.anim.frames) > 1) {
                            const anim = layer.anim;
                            const fps = Math.max(1, Number(anim.fps) || 8);
                            const dir = anim.dir || ('anim/' + layer.id);
                            const prefix = anim.prefix || 'frame_';
                            const ext = anim.ext || 'png';
                            const frames = [];
                            for (let fi = 0; fi < Number(anim.frames); fi++) {
                                frames.push(`pages/${this.pageId}/${dir}/${prefix}${String(fi).padStart(3, '0')}.${ext}?v=75`);
                            }
                            const player = {
                                layerId: layer.id,
                                frames: frames,
                                currentFrame: -1,
                                fps: fps,
                                startTime: performance.now(),
                                textures: new Array(frames.length).fill(null),
                                materials: [pMat],
                                loader: new THREE.TextureLoader(),
                                pending: new Set(),
                                flipY: true
                            };
                            const applyFirst = (tex) => {
                                tex.colorSpace = THREE.SRGBColorSpace;
                                tex.flipY = true;
                                textureCache.set(frames[0], tex);
                                player.textures[0] = tex;
                                player.currentFrame = 0;
                                pMat.map = tex;
                                pMat.needsUpdate = true;
                            };
                            if (textureCache.has(frames[0])) {
                                const cached = textureCache.get(frames[0]);
                                player.textures[0] = cached;
                                player.currentFrame = 0;
                                pMat.map = cached;
                                pMat.needsUpdate = true;
                            } else {
                                player.loader.load(frames[0], applyFirst);
                            }
                            this.sequencePlayers.push(player);
                            console.log(`[ANIM_SEQ] layer=${layer.id} frames=${frames.length} fps=${fps} dir=${dir}`);
                        }
                    };
                    let pCached = textureCache.get(pUrl);
                    if (pCached) { buildPerson(pCached); }
                    else {
                        texLoader.load(pUrl, (t) => {
                            t.colorSpace = THREE.SRGBColorSpace;
                            t.flipY = true;
                            textureCache.set(pUrl, t);
                            buildPerson(t);
                        });
                    }
                    return;
                }

                const makeMesh = (tex) => {
                    const texW = (tex.image && tex.image.width) || imgW;
                    const texH = (tex.image && tex.image.height) || imgH;
                    let geoW = BW, geoH = BH, posX = OFF_X, posY = OFF_Y;
                    let transparent = true;
                    const bb = layer.bbox; // [x1,y1,x2,y2] 像素
                    if (isBg) {
                        // 背景贴图自带四周 AI 外扩带：平面按贴图原始比例 1:1 铺满，repeat=1/offset=0。
                        // 外扩带自然落在原画矩形外圈；不再用超大 cover 平面去拉伸窄外扩带——
                        // 否则平面超出贴图边缘后被 ClampToEdge 拉成平行条纹（"直线拉出"）。
                        geoW = BW * texW / imgW;
                        geoH = BH * texH / imgH;
                        tex.repeat.set(1, 1);
                        tex.offset.set(0, 0);
                        transparent = false;
                        // 背景贴图内原画矩形未必几何居中（上下/左右扩边不均）。
                        // 按 layer.offset 把原画矩形中心对齐 Art 盒中心，避免背景相对人物/枝叶整体错位。
                        const off = layer.offset || null;
                        if (off && Number.isFinite(Number(off.x)) && Number.isFinite(Number(off.y))) {
                            const ow = Number(off.w) || imgW;
                            const oh = Number(off.h) || imgH;
                            const cxT = Number(off.x) + ow / 2;
                            const cyT = Number(off.y) + oh / 2;
                            posX = OFF_X - (cxT - texW / 2) / texW * geoW;
                            posY = OFF_Y + (cyT - texH / 2) / texH * geoH;
                            console.log(`[BG_ALIGN] offset=(${off.x},${off.y}) ${ow}x${oh} -> bg center=(${posX.toFixed(4)},${posY.toFixed(4)})`);
                        }
                    } else if (bb && bb.length === 4) {
                        const w = bb[2] - bb[0], h = bb[3] - bb[1];
                        geoW = w / imgW * BW;
                        geoH = h / imgH * BH;
                        posX = px((bb[0] + bb[2]) / 2);
                        posY = py((bb[1] + bb[3]) / 2);
                    } else {
                        // 整幅枝叶平面（透明抠图）
                        geoW = BW;
                        geoH = BH;
                    }
                    const geo = new THREE.PlaneGeometry(geoW, geoH);
                    const mat = new THREE.MeshBasicMaterial({
                        map: tex,
                        transparent: transparent,
                        side: THREE.DoubleSide,
                        depthWrite: false,
                        alphaTest: 0.04,
                        opacity: layer.opacity == null ? 1 : layer.opacity
                    });
                    const mesh = new THREE.Mesh(geo, mat);
                    // 松竹属远景背景层，与背景同 z 平面，避免俯仰相机透视下前后错位；摆动仍作用于背景原枝
                    const meshZ = OFF_Z;
                    mesh.position.set(posX, posY, meshZ);
                    mesh.renderOrder = isBg ? -2 : idx;
                    mesh.name = 'Layer_' + (layer.id || idx);
                    this.layerGroup.add(mesh);
                    this.layerMeshes.push({ mesh: mesh, layer: layer });

                    if (isBg) {
                        this.bgMesh = mesh;
                    } else if (isFoliage) {
                        // 枝叶微风摆动：锚定枝根小角度正弦，左右反向相位
                        mesh.userData = {
                            amp: layer.amp == null ? 0.07 : layer.amp,
                            speed: layer.speed == null ? 0.85 : layer.speed,
                            phase: layer.phase == null ? 0 : layer.phase,
                            dir: layer.dir == null ? 1 : layer.dir
                        };
                        this.branchMeshes.push(mesh);
                    } else if (bb && bb.length === 4 && !layer.anim) {
                        // 人物接地阴影贴片：退到背景地面层，不盖在人物前面
                        // 帧序列层走自身 shadow 序列，不在这里建椭圆兜底大圈
                        const w = (bb[2] - bb[0]) / imgW * BW;
                        const shadowW = w * (layer.shadowScale == null ? 0.62 : layer.shadowScale);
                        const shadowH = shadowW * 0.30;
                        const sGeo = new THREE.PlaneGeometry(shadowW, shadowH);
                        const sMat = new THREE.MeshBasicMaterial({
                            map: makeShadowTex(), transparent: true,
                            opacity: layer.shadowOpacity == null ? 0.6 : layer.shadowOpacity,
                            depthWrite: false, side: THREE.DoubleSide
                        });
                        const sm = new THREE.Mesh(sGeo, sMat);
                        const shadowZ = (layer.shadowZ == null ? -0.72 : layer.shadowZ) - bgZ0;
                        sm.position.set(posX, py(bb[3]) - shadowH * 0.12, OFF_Z + shadowZ);
                        sm.renderOrder = -1;
                        sm.name = 'Shadow_' + (layer.id || idx);
                        this.layerGroup.add(sm);
                    }
                };
                let cached = textureCache.get(url);
                if (cached) {
                    makeMesh(cached);
                } else {
                    texLoader.load(url, (t) => {
                        if (t.colorSpace !== undefined) t.colorSpace = THREE.SRGBColorSpace;
                        t.flipY = true;
                        textureCache.set(url, t);
                        makeMesh(t);
                    });
                }
            });

            // 落叶粒子（细小空气感浮叶/尘）
            const leafColors = [0x9c8a5e, 0xa89870, 0x8c7c52, 0xb0a278];
            const leafGeo = new THREE.PlaneGeometry(0.05, 0.034);
            for (let i = 0; i < 14; i++) {
                const lm = new THREE.MeshBasicMaterial({
                    color: leafColors[i % leafColors.length], transparent: true,
                    opacity: 0.30, side: THREE.DoubleSide, depthWrite: false
                });
                const leaf = new THREE.Mesh(leafGeo, lm);
                const resetLeaf = (l, randomY) => {
                    l.userData = {
                        x: (Math.random() - 0.5) * BW,
                        y: randomY ? (OFF_Y - BH / 2 + Math.random() * BH) : OFF_Y + BH / 2,
                        z: OFF_Z + 0.35 + Math.random() * 0.2,
                        vy: 0.08 + Math.random() * 0.08,
                        sway: 0.30 + Math.random() * 0.25,
                        phase: Math.random() * Math.PI * 2,
                        rot: Math.random() * Math.PI,
                        rotSpeed: (Math.random() - 0.5) * 0.9
                    };
                };
                resetLeaf(leaf, true);
                this.layerGroup.add(leaf);
                this.leaves.push(leaf);
            }
            // 雾气精灵
            const mistTex = makeMistTex();
            for (let k = 0; k < 6; k++) {
                const sm = new THREE.SpriteMaterial({ map: mistTex, transparent: true, opacity: 0.05 + Math.random() * 0.04, depthWrite: false });
                const sp = new THREE.Sprite(sm);
                const s = 2.0 + Math.random() * 1.6;
                sp.scale.set(s, s * 0.6, 1);
                sp.position.set(OFF_X + (Math.random() - 0.5) * BW, OFF_Y + (Math.random() - 0.5) * BH * 0.5, OFF_Z + 0.05 + Math.random() * 0.2);
                sp.userData = { vx: (Math.random() - 0.5) * 0.08, phase: Math.random() * Math.PI * 2 };
                this.layerGroup.add(sp);
                this.mists.push(sp);
            }

            // 特效每帧更新：枝叶摆动 / 落叶下落 / 雾气漂移 / 背景呼吸
            this.layerFx = {
                update: (t, dt) => {
                    for (const leaf of this.leaves) {
                        const u = leaf.userData;
                        u.y -= u.vy * dt;
                        u.phase += dt * u.sway;
                        leaf.position.x = u.x + Math.sin(u.phase) * 0.28;
                        leaf.position.y = u.y;
                        leaf.position.z = u.z;
                        u.rot += u.rotSpeed * dt;
                        leaf.rotation.z = u.rot;
                        leaf.rotation.y = Math.sin(u.phase) * 0.5;
                        if (u.y < OFF_Y - BH / 2) {
                            leaf.userData = {
                                x: (Math.random() - 0.5) * BW, y: OFF_Y + BH / 2,
                                z: OFF_Z + 0.35 + Math.random() * 0.2, vy: 0.08 + Math.random() * 0.08,
                                sway: 0.30 + Math.random() * 0.25, phase: Math.random() * Math.PI * 2,
                                rot: Math.random() * Math.PI, rotSpeed: (Math.random() - 0.5) * 0.9
                            };
                        }
                    }
                    for (const m of this.mists) {
                        const mu = m.userData;
                        m.position.x += mu.vx * dt;
                        if (m.position.x > OFF_X + BW / 2) mu.vx = -Math.abs(mu.vx);
                        if (m.position.x < OFF_X - BW / 2) mu.vx = Math.abs(mu.vx);
                        m.material.opacity = 0.04 + Math.sin(t * 0.4 + mu.phase) * 0.018;
                    }
                    if (this.bgMesh) {
                        const br = 1 + Math.sin(t * 0.5) * 0.018;
                        this.bgMesh.scale.set(br, br, 1);
                        this.bgMesh.position.z = OFF_Z + Math.sin(t * 0.5) * 0.012;
                    }
                    for (const br2 of this.branchMeshes) {
                        const bu = br2.userData;
                        br2.rotation.z = Math.sin(t * bu.speed + bu.phase) * bu.amp * bu.dir;
                    }
                }
            };

            // [LIGHT-LAB] 水平接收地面：平放（rotation.x=-PI/2）承接人物方向投影；
            // 半透明暖色，不压暗原画地面笔触。竖直贴面接不住水平投影，故不用竖直板。
            if (this.pageId === 'page0002') {
                const groundGeo = new THREE.PlaneGeometry(BW, BH);
                const groundMat = new THREE.MeshStandardMaterial({
                    color: 0x6e5f49, transparent: true, opacity: 0.20,
                    roughness: 1, metalness: 0, side: THREE.DoubleSide
                });
                const ground = new THREE.Mesh(groundGeo, groundMat);
                ground.rotation.x = -Math.PI / 2;
                ground.position.set(OFF_X, OFF_Y - BH / 2 - 0.02, OFF_Z);
                ground.receiveShadow = true;
                ground.renderOrder = -1;
                ground.name = 'Layer_LitGround';
                this.layerGroup.add(ground);
            }

            // 背景兜缝背板：置于最底层之后，环视露边时用暖暗色兜住，避免四周纯黑空洞
            const backGeo = new THREE.PlaneGeometry(BW * 3.0, BH * 3.0);
            const backMat = new THREE.MeshBasicMaterial({ color: 0x17130e, side: THREE.DoubleSide });
            const backMesh = new THREE.Mesh(backGeo, backMat);
            backMesh.position.set(OFF_X, OFF_Y, -1.3);
            backMesh.renderOrder = -3;
            backMesh.name = 'Layer_Backdrop';
            this.layerGroup.add(backMesh);

            // [BUBBLE] 保存标定盒供场景内气泡定位，随后按当前场景气泡建演员
            this.calib = { BW: BW, BH: BH, OFF_X: OFF_X, OFF_Y: OFF_Y, OFF_Z: OFF_Z, imgW: imgW, imgH: imgH };
            this.buildBubbles();

            // 有分层时隐藏 GLB 整页底图与后台参考物，避免与前景抠图重影
            if (this.model) {
                // [贴片路线] GLB 内人物 relief 旧壳全部隐藏，不放出真实受光网格；
                // 人物由 layers.json 贴片/帧序列驱动，避免旧壳与贴片叠出双层轮廓（旧 litKeep 放行已移除）。
                const litKeep = [];
                const hidePrefixes = ['ArtMesh', 'Art', 'L_ColorPaletteGeo', 'Border',
                    'Plane', 'Materials', 'Letters_', 'LAYER_', 'AI25D'];
                this.model.traverse((child) => {
                    if (!child.isMesh) return;
                    const names = [child.name || '', (child.mesh && child.mesh.name) || ''];
                    const isLit = litKeep.some((k) => names.some((n) => n.indexOf(k) === 0));
                    if (isLit) {
                        const map = child.material && child.material.map;
                        child.material = buildLitStandard(map);
                        child.customDepthMaterial = buildLitDepth(map);
                        child.castShadow = true;
                        child.receiveShadow = true;
                        return;
                    }
                    const hit = hidePrefixes.some((pf) => names.some((n) => n.indexOf(pf) === 0));
                    if (hit) child.visible = false;
                });
            }
        }

        // [BUBBLE] 按 bubbleDataCache 当前场景气泡，在场景内建对话气泡演员（老版现成 wordballoon GLB 几何）
        async buildBubbles() {
            try {
            if (this.bubbleGroup) {
                this.scene.remove(this.bubbleGroup);
                this.bubbleGroup.traverse(o => { if (o.isMesh && o.geometry) o.geometry.dispose(); });
            }
            this.bubbleActors = [];
            this.bubbleGroup = null;
            if (!this.calib) return;
            const all = (bubbleDataCache && bubbleDataCache.bubbles) || [];
            const scene = this.blenderScene;
            const list = scene ? all.filter(b => b.scene === scene) : [];
            if (!list.length) return;

            const c = this.calib;
            const px = v => c.OFF_X + (v / c.imgW - 0.5) * c.BW;
            const py = v => c.OFF_Y + (0.5 - v / c.imgH) * c.BH;

            this.bubbleGroup = new THREE.Group();
            this.bubbleGroup.name = 'Scene_Bubbles';
            const actors = await Promise.all(list.map(b => createBubbleActor(b, c, px, py)));
            for (const actor of actors) {
                this.bubbleGroup.add(actor.group);
                this.bubbleActors.push(actor);
            }
            this.scene.add(this.bubbleGroup);
            // 重建后恢复调度器当前激活句（异步加载竞态保护）
            if (audioDirector.activeId) this.showBubble(audioDirector.activeId);
            } catch (err) {
                console.error('[BUBBLE] buildBubbles failed:', err);
            }
        }

        showBubble(id) {
            for (const a of this.bubbleActors) {
                a.group.visible = (a.id === id);
            }
        }

        hideAllBubbles() {
            for (const a of this.bubbleActors) a.group.visible = false;
        }

        updateBubbles(now) {
            const t = now / 1000;
            for (const a of this.bubbleActors) {
                if (!a.group.visible) continue;
                const breath = 1 + Math.sin(t * 3.0 + a.phase) * 0.03;
                const s = a.baseScale * breath;
                a.group.scale.set(s, s, 1);
                a.group.position.y = a.baseY + Math.sin(t * 3.0 + a.phase) * 0.02;
            }
        }

        initControls(element) {
            if (this.controls) {
                if (this.controls.domElement === element) return;
                // 5.2 FIX: Safe dispose check
                if (typeof this.controls.dispose === 'function') {
                    this.controls.dispose();
                }
                this.controls = null;
            }
            if (typeof THREE.OrbitControls !== 'undefined') {
                this.controls = new THREE.OrbitControls(this.camera, element);
                this.controls.enableDamping = true;
                this.controls.dampingFactor = 0.05;
                this.controls.screenSpacePanning = false;

                // 2.5D 伪3D：只允许正面小角度环视，禁止 360° 转到侧面/背面，
                // 避免分层纸片人物跑出背景边界、露出平面背面。
                this.controls.enableZoom = true;
                this.controls.enableRotate = true;
                this.controls.enablePan = false; // 伪3D 不允许平移拖走人物
                const A_ZOOM = 0.30;   // 左右摇头 ±17.2°
                const P_ZOOM = 0.20;   // 上下点头 ±11.5°
                this.controls.minAzimuthAngle = -A_ZOOM;
                this.controls.maxAzimuthAngle = A_ZOOM;
                this.controls.minPolarAngle = Math.PI / 2 - P_ZOOM;
                this.controls.maxPolarAngle = Math.PI / 2 + P_ZOOM;
                this.controls.target.set(0, 0, 0);
            }
        }
    }

    /* ================= 场景内对话气泡（普通圆角矩形泡 + 文字平面） ================= */

    async function createBubbleActor(b, c, px, py) {
        const anchor = b.anchor || {};
        const ax = Number(anchor.x != null ? anchor.x : c.imgW / 2);
        const ay = Number(anchor.y != null ? anchor.y : c.imgH / 3);

        // 普通圆角矩形对话框（无尾）：黑描边底 + 暖白填充面，Three 标准 Shape，不依赖老版 GLB 模板。
        // 泡宽按背景宽的约 1/5 取，贴合原画比例，避免整幅画面被大泡压住。
        const worldW = c.BW * 0.21;
        const textTex = makeTextTexture(b.text || '');
        const tRatio = textTex.image.height / Math.max(1, textTex.image.width);
        const worldH = Math.max(worldW * 0.56, worldW * 0.74 * tRatio + worldW * 0.14);
        const bw = worldW * 0.02; // 描边宽

        function roundedRect(w, h, r) {
            const s = new THREE.Shape();
            const x = -w / 2, y = -h / 2;
            r = Math.min(r, w / 2, h / 2);
            s.moveTo(x + r, y);
            s.lineTo(x + w - r, y); s.quadraticCurveTo(x + w, y, x + w, y + r);
            s.lineTo(x + w, y + h - r); s.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
            s.lineTo(x + r, y + h); s.quadraticCurveTo(x, y + h, x, y + h - r);
            s.lineTo(x, y + r); s.quadraticCurveTo(x, y, x + r, y);
            return s;
        }
        const round = Math.min(worldH * 0.3, worldW * 0.18);
        const outline = new THREE.Mesh(
            new THREE.ShapeGeometry(roundedRect(worldW + 2 * bw, worldH + 2 * bw, round + bw)),
            new THREE.MeshBasicMaterial({ color: '#1a1a1a', side: THREE.DoubleSide, transparent: true, depthWrite: false, depthTest: false }));
        outline.position.z = -0.005; outline.renderOrder = 100; outline.frustumCulled = false;
        const fill = new THREE.Mesh(
            new THREE.ShapeGeometry(roundedRect(worldW, worldH, round)),
            new THREE.MeshBasicMaterial({ color: '#fdf8ee', side: THREE.DoubleSide, transparent: true, depthWrite: false, depthTest: false }));
        fill.position.z = 0; fill.renderOrder = 100; fill.frustumCulled = false;

        // 文字（透明纹理，泡内居中，水平不偏转）
        const tGeo = new THREE.PlaneGeometry(worldW * 0.74, worldW * 0.74 * tRatio);
        const tMat = new THREE.MeshBasicMaterial({
            map: textTex, transparent: true, depthWrite: false, depthTest: false, side: THREE.DoubleSide
        });
        const tMesh = new THREE.Mesh(tGeo, tMat);
        tMesh.position.z = 0.02;
        tMesh.renderOrder = 101;
        tMesh.frustumCulled = false;

        const group = new THREE.Group();
        group.add(outline);
        group.add(fill);
        group.add(tMesh);
        group.position.set(px(ax), py(ay), c.OFF_Z + 1.3);
        group.visible = false;
        return {
            id: b.id, group, mesh: tMesh,
            baseScale: 1, baseY: group.position.y,
            phase: Math.random() * Math.PI * 2
        };
    }

    function makeTextTexture(text) {
        const pad = 18, fontSize = 46, lineH = 60, perLine = 7;
        const chars = [...(text || '')];
        const lines = [];
        for (let i = 0; i < chars.length; i += perLine) {
            lines.push(chars.slice(i, i + perLine).join(''));
        }
        const W = 512;
        const H = Math.round(pad * 2 + lines.length * lineH);
        const cv = document.createElement('canvas');
        cv.width = W; cv.height = H;
        const ctx = cv.getContext('2d');
        ctx.clearRect(0, 0, W, H);

        // 文字（透明底，叠加在老版泡体内部）
        ctx.fillStyle = '#2b2118';
        ctx.font = fontSize + 'px "Noto Sans SC", "Microsoft YaHei", sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        const textY = pad + (H - pad * 2 - lines.length * lineH) / 2;
        lines.forEach((ln, i) => {
            ctx.fillText(ln, W / 2, textY + lineH * (i + 0.5));
        });

        const tex = new THREE.CanvasTexture(cv);
        if (THREE.SRGBColorSpace !== undefined) tex.colorSpace = THREE.SRGBColorSpace;
        tex.flipY = true;
        return tex;
    }

    // 细长弯尾模板：两条贝塞尔边夹成向说话人方向外鼓的弯弧，末端收窄成尖角
    // 泡体+弯尾连续轮廓：底边在尾巴处断开，弯尾接进同一条轮廓，根部不封死；弯尾细长、外鼓、末端收尖
    function drawBubbleOutline(ctx, bx, by, bw, bh, r, tx, tipY, tail) {
        const rootW = 20, bend = 34;
        const d = tail === 'down-left' ? -1 : tail === 'down-right' ? 1 : 0;
        const baseY = by + bh, L = tipY - baseY;
        const T = { x: tx + d * 30, y: tipY };
        const A = { x: tx - rootW / 2, y: baseY };
        const B = { x: tx + rootW / 2, y: baseY };
        const m1 = baseY + L * 0.3, m2 = baseY + L * 0.65;
        ctx.beginPath();
        // 底边左段 -> 尾巴根左
        ctx.moveTo(bx + r, baseY);
        ctx.lineTo(A.x, A.y);
        // 外边（d 侧）外鼓成弧到尖
        ctx.bezierCurveTo(A.x + d * bend, m1, T.x + d * 12, m2, T.x, T.y);
        // 内边回收成尖回根右
        ctx.bezierCurveTo(T.x - d * 6, baseY + L * 0.6, B.x - d * 4, baseY + L * 0.28, B.x, B.y);
        // 底边右段 -> 右下圆角
        ctx.lineTo(bx + bw - r, baseY);
        ctx.arcTo(bx + bw, baseY, bx + bw, baseY - r, r);
        ctx.lineTo(bx + bw, by + r);
        ctx.arcTo(bx + bw, by, bx + bw - r, by, r);
        ctx.lineTo(bx + r, by);
        ctx.arcTo(bx, by, bx, by + r, r);
        ctx.lineTo(bx, baseY - r);
        ctx.arcTo(bx, baseY, bx + r, baseY, r);
        ctx.closePath();
    }

    function init() {
        try {
            if (typeof THREE === 'undefined') {
                showError('Three.js 未加载，请检查 assets/js/vendors/three.min.js');
                return;
            }

            renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
            renderer.setPixelRatio(window.devicePixelRatio);
            renderer.setSize(window.innerWidth, window.innerHeight);
            renderer.shadowMap.enabled = true;
            renderer.shadowMap.type = THREE.PCFSoftShadowMap;
            // 去 ACES Filmic：它会压低饱和、抬灰发淡，工笔原画应按 sRGB 直出，不做电影级色调映射
            renderer.toneMapping = THREE.NoToneMapping;
            renderer.autoClear = false;
            
            if (renderer.outputColorSpace !== undefined) {
                renderer.outputColorSpace = THREE.SRGBColorSpace;
            }
            
            container.appendChild(renderer.domElement);
            
            if (typeof THREE.GLTFLoader === 'undefined') {
                showError('GLTFLoader 未加载');
                return;
            }
            loader = new THREE.GLTFLoader();

            // 长卷(scrolling)矩形视口取景尚未对齐真机（#426），默认分页(paging)；手机窄屏锁定分页、隐藏切换按钮
            viewMode = 'paging';
            if (isCoarseMobile() && btnToggle) btnToggle.style.display = 'none';
            
            btnToggle.onclick = toggleMode;
            document.getElementById('btn-prev').onclick = () => switchPagingPage(currentIdx - 1);
            document.getElementById('btn-next').onclick = () => switchPagingPage(currentIdx + 1);
            if (btnStart) btnStart.onclick = dismissCover;
            window.addEventListener('resize', onWindowResize);
            document.addEventListener('keydown', onKeyDown);
            document.addEventListener('touchstart', onSwipeStart, { capture: true, passive: true });
            document.addEventListener('touchend', onSwipeEnd, { capture: true });
            document.addEventListener('pointerdown', onSwipeStart, { capture: true });
            document.addEventListener('pointerup', onSwipeEnd, { capture: true });

            // [BUBBLE] 语音总开关（单一按钮）+ 首手势解锁自动播放
            const audioBtn = document.getElementById('btn-bubble-audio');
            const syncAudioBtn = () => { if (audioBtn) audioBtn.textContent = audioDirector.enabled ? '🔊 语音：开' : '🔇 语音：关'; };
            if (audioBtn) audioBtn.onclick = () => { audioDirector.toggle(); if (audioDirector.enabled) audioDirector.unlock(); syncAudioBtn(); };
            const primeOnce = () => { audioDirector.start(); audioDirector.unlock(); };
            ['pointerdown', 'keydown', 'touchstart'].forEach(ev => document.addEventListener(ev, primeOnce, { once: true }));
            syncAudioBtn();

            loadIndex();
            // [B2_25D] in-app 后台标签会暂停 rAF，改用 setInterval 驱动渲染循环
            setInterval(animate, 1000 / 60);
        } catch (err) {
            showError('初始化失败: ' + err.message);
        }
    }

    async function loadIndex() {
        try {
            const res = await fetch(`pages/index.json?t=${Date.now()}`);
            const data = await res.json();
            pages = data.pages || [];
            bookTitle.textContent = data.book_title || '连环画';

            // 填充片头封面：标题 / 简介 / 分镜缩略图
            if (coverTitle) coverTitle.textContent = data.book_title || '连环画';
            if (coverIntro) coverIntro.textContent = data.intro || '一段工笔连环画，逐页演播。';
            if (coverThumbs) {
                coverThumbs.innerHTML = '';
                pages.forEach(p => {
                    if (!p.thumbnail) return;
                    const img = document.createElement('img');
                    img.src = 'pages/' + p.thumbnail;
                    img.alt = p.title || '';
                    coverThumbs.appendChild(img);
                });
            }

            frameViews = pages.map((p, i) => new FrameView(p, p.page_id, i));

            syncUI();

            if (viewMode === 'paging') {
                switchPagingPage(0);
            } else {
                initScrollingMode();
            }

            // 深链直达（?page= / ?scene=）跳过封面；否则等点“开始阅读”
            const params = new URLSearchParams(window.location.search);
            if (params.get('page') || params.get('scene')) dismissCover();

            loadingOverlay.style.opacity = 0;
            setTimeout(() => loadingOverlay.style.display = 'none', 500);
        } catch (e) {
            showError('加载失败: ' + e.message);
        }
    }

    function dismissCover() {
        coverDismissed = true;
        if (coverOverlay) coverOverlay.classList.add('hidden');
        document.body.classList.add('entered');
        if (typeof audioDirector !== 'undefined') { audioDirector.start(); audioDirector.unlock(); }
    }

    function syncUI() {
        if (isCoarseMobile()) viewMode = 'paging'; // 手机端始终分页，不进长卷
        document.body.className = `mode-${viewMode}`;
        if (coverDismissed) document.body.classList.add('entered');
        btnToggle.textContent = viewMode === 'paging' ? '切换模式：分页' : '切换模式：纵向';
        
        if (viewMode === 'paging') {
            scrollContainer.style.display = 'none';
            container.style.pointerEvents = 'auto';
        } else {
            scrollContainer.style.display = 'block';
            container.style.pointerEvents = 'none';
        }
    }

    function toggleMode() {
        viewMode = viewMode === 'paging' ? 'scrolling' : 'paging';
        syncUI();
        if (viewMode === 'paging') {
            switchPagingPage(currentIdx);
        } else {
            initScrollingMode();
        }
    }

    function switchPagingPage(idx) {
        if (idx < 0 || idx >= frameViews.length) return;
        audioDirector.stop();
        currentIdx = idx;
        const frame = frameViews[idx];
        frame.initControls(renderer.domElement);
        frame.load();
        pageIndicator.textContent = `第 ${idx + 1} 页 / 共 ${pages.length} 页`;
        // 整幅视频：非当前页暂停释放后台解码，当前页恢复播放
        frameViews.forEach((f, i) => {
            if (typeof f.setFullFrameActive === 'function') f.setFullFrameActive(i === idx);
        });
        // 相邻幕预加载：后台下载进缓存，非当前页保持暂停
        [idx - 1, idx + 1].forEach(neighbor => {
            if (neighbor < 0 || neighbor >= frameViews.length) return;
            const nf = frameViews[neighbor];
            if (nf && !nf.loaded && !nf.loading) nf.load();
        });
        // 换页后按新 Scene 重绘气泡条带
        if (typeof refreshBubblesForCurrentPage === "function") {
            refreshBubblesForCurrentPage();
        }
    }

    function refreshBubblesForCurrentPage() {
        try { if (typeof renderBubbleStrip === "function") renderBubbleStrip(); }
        catch (e) { }
    }

    function initScrollingMode() {
        scrollContainer.innerHTML = '';
        console.log(`[VERTICAL] Initializing scrolling mode for ${frameViews.length} frames`);
        frameViews.forEach((frame, i) => {
            const placeholder = document.createElement('div');
            placeholder.className = 'frame-placeholder';
            placeholder.id = `frame-${i}`;
            scrollContainer.appendChild(placeholder);
            frame.placeholder = placeholder;
            frame.initControls(placeholder);
            console.log(`[VERTICAL] Creating FrameView ${i}: ${frame.pageId}`);
        });
        // 按需加载由渲染循环视口 culling 兜底：placeholder 进入视口后再 frame.load()（见 animate 段）
    }

    function onWindowResize() {
        renderer.setSize(window.innerWidth, window.innerHeight);
        const aspect = window.innerWidth / window.innerHeight;
        const ffAspect = usableRect().aspect;
        frameViews.forEach(f => {
            if (f.camera) {
                // 整幅模式按可用区比例投影；scrolling 视口是原画横条矩形，相机 aspect 用原画比
                const ffMode = !!f.fullFrameMesh;
                f.camera.aspect = ffMode ? ffAspect : ((f.width && f.height) ? f.width / f.height : aspect);
                f.camera.updateProjectionMatrix();
            }
            f.updatePlaceholderSize();
            if (typeof f.fitFullFrame === 'function') f.fitFullFrame();
            // 整幅单层视频由 fitFullFrame 取景，不走旧分层/GLB 的 fitView，避免相机被推远或偏转
            if (!f.fullFrameMesh) f.fitView();
        });
    }

    function onKeyDown(e) {
        if (viewMode === 'paging') {
            if (e.key === 'ArrowLeft') switchPagingPage(currentIdx - 1);
            if (e.key === 'ArrowRight') switchPagingPage(currentIdx + 1);
        }
    }

    // 手机上下滑翻页：上滑下一页、下滑上一页；仅分页模式，纵向滑动主导，阈值避免误触
    // 双通道 touch + pointer，捕获阶段先于 OrbitControls 收到，避免手势被 canvas 控制器抢占
    let swipeStartX = 0, swipeStartY = 0, swipeStartT = 0, swiped = false, swiping = false;
    function _swipePt(e) {
        const t = (e.touches && e.touches[0]) || (e.changedTouches && e.changedTouches[0]) || e;
        return { x: t.clientX, y: t.clientY };
    }
    function _swipeInUi(el) {
        return !!(el && el.closest && el.closest('.controls, #bubble-strip, #cover-overlay, .header'));
    }
    function onSwipeStart(e) {
        if (e.pointerType === 'mouse') return; // 鼠标走按钮/键盘，不参与翻页手势
        if (_swipeInUi(e.target)) return;
        const p = _swipePt(e);
        swipeStartX = p.x; swipeStartY = p.y; swipeStartT = Date.now();
        swiped = false; swiping = true;
    }
    function onSwipeEnd(e) {
        if (!swiping || swiped || viewMode !== 'paging') return;
        if (_swipeInUi(e.target)) return;
        const p = _swipePt(e);
        const dx = p.x - swipeStartX, dy = p.y - swipeStartY, dt = Date.now() - swipeStartT;
        swiping = false;
        if (dt > 700) return; // 按住拖移不算翻页
        if (Math.abs(dy) < 50 || Math.abs(dy) < Math.abs(dx)) return; // 纵向主导且够长
        swiped = true;
        if (dy < 0) switchPagingPage(currentIdx + 1); // 上滑 → 下一页
        else switchPagingPage(currentIdx - 1);       // 下滑 → 上一页
    }

    function animate() {
        // [B2_25D] 渲染循环由 init 中的 setInterval 驱动，不再用 rAF（后台标签 rAF 会被暂停）

        try {
            renderer.setScissorTest(false);
            renderer.setClearColor(0x05070a);
            renderer.clear();

            if (viewMode === 'paging') {
                const frame = frameViews[currentIdx];
                if (frame) {
                    // NEW: Update AnimationMixer
                    if (frame.mixer) {
                        const delta = frame.clock.getDelta();
                        frame.mixer.update(delta);
                    }

                    if (frame.controls) frame.controls.update();

                    // [B2_25D] 分层特效：枝叶摆动 / 落叶 / 雾气 / 背景呼吸
                    if (frame.layerFx) frame.layerFx.update(performance.now() / 1000, 0.016);
                    if (frame.updateBubbles) frame.updateBubbles(performance.now());
                    audioDirector.tick(performance.now());
                    
                    // 5.2 FIX: 视频材质强制更新逻辑 (增加 videoWidth 判断防止 WebGL 报错)
                    if (frame.videoMaterials) {
                        frame.videoMaterials.forEach(m => {
                            if (m.map && m.map.isVideoTexture) {
                                const v = m.map.image;
                                if (v && v.videoWidth > 0) {
                                    m.map.needsUpdate = true;
                                }
                            }
                        });
                    }
                    
                    // 5.2 FIX: 图片序列帧更新逻辑
                    if (frame.sequencePlayers && frame.sequencePlayers.length > 0) {
                        const now = performance.now();
                        frame.sequencePlayers.forEach(p => {
                            if (p.frames.length < 2) return;

                            // [SHADOW_SEQ] 跟随人物序列的阴影层：帧号直接取主人物 player，不独立计时
                            let frameIndex;
                            if (p.follow) {
                                const master = frame.sequencePlayers.find(q => q.layerId === p.follow);
                                if (!master || master.currentFrame < 0) return;
                                frameIndex = master.currentFrame;
                            } else {
                                const elapsed = now - p.startTime;
                                frameIndex = Math.floor(elapsed / (1000 / p.fps)) % p.frames.length;
                            }

                            if (frameIndex !== p.currentFrame) {
                                const tex = p.textures[frameIndex];
                                if (tex) {
                                    console.log(`[SEQ] FRAME old=${p.currentFrame} new=${frameIndex}`);
                                    p.currentFrame = frameIndex;
                                    p.materials.forEach(mat => {
                                        mat.map = tex;
                                        mat.needsUpdate = true;
                                    });
                                } else {
                                    // 目标帧尚未下载：按需拉取，加载完成前维持当前帧
                                    frame.ensureSeqFrame(p, frameIndex);
                                }
                            }
                        });
                    }
                    
                    // 5.2 FIX: Maintain Aspect Ratio in Paging Mode
                    const winW = window.innerWidth;
                    const winH = window.innerHeight;
                    const frameAspect = frame.width / frame.height;
                    const winAspect = winW / winH;
                    const ffMode = !!frame.fullFrameMesh;

                    let viewW, viewH, viewL, viewB;
                    if (ffMode) {
                        // 整幅视频：全屏视口，相机按视口比例，cover 铺满不留黑边
                        viewW = winW; viewH = winH; viewL = 0; viewB = 0;
                    } else if (winAspect > frameAspect) {
                        viewH = winH;
                        viewW = winH * frameAspect;
                        viewL = (winW - viewW) / 2;
                        viewB = 0;
                    } else {
                        viewW = winW;
                        viewH = winW / frameAspect;
                        viewL = 0;
                        viewB = (winH - viewH) / 2;
                    }

                    renderer.setViewport(viewL, viewB, viewW, viewH);
                    renderer.setScissor(viewL, viewB, viewW, viewH);
                    if (frame.camera) {
                        frame.camera.aspect = ffMode ? winAspect : (viewW / viewH);
                        frame.camera.updateProjectionMatrix();
                    }
                    // [MODERN_CAMERA] 严禁手动改写投影参数，直接使用原生 Camera 渲染
                    renderer.setScissorTest(true);
                    renderer.render(frame.scene, frame.camera);
                    renderer.setScissorTest(false);
                }
            } else {
                renderer.setScissorTest(true);
                frameViews.forEach(frame => {
                    if (!frame.placeholder) return;
                    
                    const rect = frame.placeholder.getBoundingClientRect();
                    // Culling: Only render if visible
                    if (rect.bottom < 0 || rect.top > window.innerHeight) return;
                    
                    if (!frame.loaded) frame.load();

                    const width = rect.right - rect.left;
                    const height = rect.bottom - rect.top;
                    const left = rect.left;
                    const bottom = window.innerHeight - rect.bottom;

                    if (width <= 0 || height <= 0) return;

                    // 5.2 FIX: Clamp scissor/viewport to avoid negative values or overflows
                    const scissorLeft = Math.max(0, left);
                    const scissorBottom = Math.max(0, bottom);
                    const scissorWidth = Math.min(width, window.innerWidth - scissorLeft);
                    const scissorHeight = Math.min(height, window.innerHeight - scissorBottom);

                    renderer.setViewport(left, bottom, width, height);
                    renderer.setScissor(scissorLeft, scissorBottom, scissorWidth, scissorHeight);
                    const _rv = renderer.getViewport(new THREE.Vector4());
                    frame.placeholder.dataset.rvp = JSON.stringify([+_rv.x.toFixed(1),+_rv.y.toFixed(1),+_rv.z.toFixed(1),+_rv.w.toFixed(1), renderer.drawingBufferWidth, renderer.drawingBufferHeight]);

                    if (!frame._viewDiag) {
                        frame._viewDiag = true;
                        console.error(`[VIEW] ${frame.pageId} rect=(${Math.round(rect.left)},${Math.round(rect.top)})-(${Math.round(rect.right)},${Math.round(rect.bottom)}) w=${Math.round(width)} h=${Math.round(height)} left=${Math.round(left)} bottom=${Math.round(bottom)} win=${window.innerWidth}x${window.innerHeight} aspect=${(width/height).toFixed(3)} camAspect=${frame.camera ? frame.camera.aspect.toFixed(3) : 'n/a'}`);
                    }

                    // 投影锥与横条视口矩形同宽高比，避免整窗竖屏比污染造成错位
                    if (frame.camera) {
                        frame.camera.aspect = (height > 0) ? width / height : 1;
                        frame.camera.updateProjectionMatrix();
                        frame.placeholder.dataset.cam = JSON.stringify({ aspect: +frame.camera.aspect.toFixed(3), fov: +frame.camera.fov.toFixed(1), pos: [+frame.camera.position.x.toFixed(2),+frame.camera.position.y.toFixed(2),+frame.camera.position.z.toFixed(2)], vw: Math.round(width), vh: Math.round(height) });
                    }

                    // NEW: Update AnimationMixer (Scrolling)
                    if (frame.mixer) {
                        const delta = frame.clock.getDelta();
                        frame.mixer.update(delta);
                    }

                    if (frame.controls) frame.controls.update();

                    // [B2_25D] 分层特效：枝叶摆动 / 落叶 / 雾气 / 背景呼吸
                    if (frame.layerFx) frame.layerFx.update(performance.now() / 1000, 0.016);
                    if (frame.updateBubbles) frame.updateBubbles(performance.now());
                    audioDirector.tick(performance.now());
                    
                    // 5.2 FIX: 视频材质强制更新逻辑 (增加 videoWidth 判断防止 WebGL 报错)
                    if (frame.videoMaterials) {
                        frame.videoMaterials.forEach(m => {
                            if (m.map && m.map.isVideoTexture) {
                                const v = m.map.image;
                                if (v && v.videoWidth > 0) {
                                    m.map.needsUpdate = true;
                                }
                            }
                        });
                    }

                    // 5.2 FIX: 图片序列帧更新逻辑
                    if (frame.sequencePlayers && frame.sequencePlayers.length > 0) {
                        const now = performance.now();
                        frame.sequencePlayers.forEach(p => {
                            if (p.frames.length < 2) return;

                            let frameIndex;
                            if (p.follow) {
                                const master = frame.sequencePlayers.find(q => q.layerId === p.follow);
                                if (!master || master.currentFrame < 0) return;
                                frameIndex = master.currentFrame;
                            } else {
                                const elapsed = now - p.startTime;
                                frameIndex = Math.floor(elapsed / (1000 / p.fps)) % p.frames.length;
                            }

                            if (frameIndex !== p.currentFrame) {
                                const tex = p.textures[frameIndex];
                                if (tex) {
                                    console.log(`[SEQ] FRAME old=${p.currentFrame} new=${frameIndex}`);
                                    p.currentFrame = frameIndex;
                                    p.materials.forEach(mat => {
                                        mat.map = tex;
                                        mat.needsUpdate = true;
                                    });
                                } else {
                                    // 目标帧尚未下载：按需拉取，加载完成前维持当前帧
                                    frame.ensureSeqFrame(p, frameIndex);
                                }
                            }
                        });
                    }

                    renderer.render(frame.scene, frame.camera);
                });
            }
        } catch (err) {
            console.error("Render loop error:", err);
        }
    }

    function showError(msg) {
        errorOverlay.textContent = msg;
        errorOverlay.style.display = 'flex';
        loadingOverlay.style.display = 'none';
    }

    /* ================= 气泡条带（新增，不影响既有逻辑） ================= */
    let bubbleDataCache = null;

    // [BUBBLE] 串行语音调度器：按 start_sec 顺序播放，激活句驱动场景内气泡显隐
    const audioDirector = {
        el: null,
        tracks: [],
        enabled: true,
        started: false,
        frame: null,
        activeId: null,
        startTime: 0,
        unlocked: false,
        onActive: null,
        hasPlayed: false,
        audioUrl(src) {
            if (!src) return src;
            const sep = src.includes('?') ? '&' : '?';
            return src + sep + 'v=185';
        },
        ensureEl() {
            if (!this.el) {
                this.el = new Audio();
                this.el.preload = 'auto';
                this.el.style.display = 'none';
                document.body.appendChild(this.el);
            }
            return this.el;
        },
        unlock() {
            const el = this.ensureEl();
            // 首次解锁前音频被浏览器拦截，句已被时间轴推进跳过；尚未真正出声过就把调度起点重置到当前，回到第一句从头对齐，避免漏首句
            if (!this.hasPlayed) {
                this.startTime = performance.now();
                this.activeId = null;
            }
            const cur = this.tracks.find(t => t.id === this.activeId) || this.tracks[0];
            if (cur && cur.audio && el.getAttribute('data-src') !== cur.audio) { el.src = this.audioUrl(cur.audio); el.setAttribute('data-src', cur.audio); }
            const p = el.play();
            if (p) p.then(() => { this.unlocked = true; }).catch(() => {});
        },
        load(list) {
            // 仅刷新曲目表，不打断当前正在播放的一句（renderBubbleStrip 会被多处重复调用）
            this.tracks = (list || []).slice().sort((a, b) => (a.start_sec || 0) - (b.start_sec || 0));
        },
        tick(now) {
            // 气泡显隐纯由时间轴区间驱动；音频只并行尽力播放，不回调推进下一句，避免竞态
            if (!this.started || !this.tracks.length) return;
            const elapsed = (now - this.startTime) / 1000;
            let found = null;
            for (const tr of this.tracks) {
                const s = tr.start_sec || 0;
                const e = tr.end_sec != null ? tr.end_sec : s + (tr.duration_sec || 0);
                if (elapsed >= s && elapsed < e) { found = tr; break; }
            }
            const id = found ? found.id : null;
            if (id !== this.activeId) {
                this.setActive(id);
                this.playTrack(found);
            }
        },
        setActive(id) {
            this.activeId = id;
            if (this.frame) this.frame.showBubble(id);
            if (this.onActive) this.onActive(id);
        },
        playTrack(tr) {
            if (!this.enabled || !tr || !tr.audio) return;
            const el = this.ensureEl();
            if (el.getAttribute('data-src') !== tr.audio) { el.src = this.audioUrl(tr.audio); el.setAttribute('data-src', tr.audio); }
            const p = el.play();
            if (p) p.then(() => { this.hasPlayed = true; }).catch(err => console.warn('[AUDIO] play rejected:', tr.id, err && err.name, err && err.message));
        },
        stop() {
            if (this.el) this.el.pause();
            this.setActive(null);
        },
        start() {
            if (this.started || !this.tracks.length) return;
            this.started = true;
            this.startTime = performance.now();
        },
        toggle() {
            this.enabled = !this.enabled;
            if (!this.enabled) this.stop();
            else this.start();
            return this.enabled;
        }
    };

    function bubbleSceneParam() {
        try {
            const m = new URLSearchParams(window.location.search).get("scene");
            return m ? m : null;
        } catch (e) { return null; }
    }

    function bubbleSceneForCurrentFrame() {
        // 1) URL 上的 ?scene=...  2) 当前页 page.json 的 scene 字段
        const param = bubbleSceneParam();
        if (param) return param;
        try {
            const f = frameViews[currentIdx];
            // this.pageData 只是 index.json 摘要，没有 scene；真正的 page.json
            // 在 loadPage() 里存到了 this.blenderScene。
            if (f) {
                if (f.blenderScene) return f.blenderScene;
                if (f.pageData && f.pageData.scene) return f.pageData.scene;
            }
        } catch (e) { }
        return null;
    }

    function fmtSec(v) {
        const n = Number(v) || 0;
        return n.toFixed(2) + "s";
    }

    function renderBubbleStrip() {
        const strip = document.getElementById("bubble-strip");
        if (!strip) return;
        strip.innerHTML = "";

        const all = (bubbleDataCache && bubbleDataCache.bubbles) || [];

        const scene = bubbleSceneForCurrentFrame();
        const list = scene ? all.filter(b => b.scene === scene) : [];

        audioDirector.frame = frameViews[currentIdx] || null;
        audioDirector.load(list);
        audioDirector.start();

        // 底部条不跟随对白切换：onActive 旧版只刷底部对白文字，这里解耦。
        audioDirector.onActive = null;

        strip.style.display = "";

        // 底部条固定显示当前帧旁白文字脚本（page.json dialogue）；角色对白只由人物旁气泡承载。
        {
            const f = frameViews[currentIdx];
            const d = f && f.dialogue;
            if (d && d.text) {
                const card = document.createElement("div");
                card.className = "bubble-card";
                const text = document.createElement("div");
                text.className = "bc-text";
                text.textContent = d.text;
                card.appendChild(text);
                const meta = document.createElement("div");
                meta.className = "bc-meta";
                const mk = (label, value) => {
                    const sp = document.createElement("span");
                    sp.appendChild(document.createTextNode(label + " "));
                    const bb = document.createElement("b");
                    bb.textContent = value;
                    sp.appendChild(bb);
                    return sp;
                };
                meta.appendChild(mk("说话人", d.speaker || "（旁白）"));
                card.appendChild(meta);
                if (d.audio) {
                    const au = document.createElement("audio");
                    au.controls = true;
                    au.preload = "none";
                    au.src = d.audio;
                    card.appendChild(au);
                } else {
                    const na = document.createElement("div");
                    na.className = "bc-noaudio";
                    na.textContent = "（无配音文件）";
                    card.appendChild(na);
                }
                strip.appendChild(card);
                return;
            }
            const note = document.createElement("div");
            note.className = "bubble-strip-title";
            note.textContent = scene ? ("本场景无旁白脚本：" + scene) : "本场景无旁白脚本";
            strip.appendChild(note);
            console.log("[BUBBLES] scene=" + scene + " matched " + list.length + " bubbles");
        }
    }

    async function loadBubbleData() {
        try {
            const res = await fetch("bubble_data.json?t=" + Date.now());
            if (!res.ok) {
                console.log("[BUBBLES] bubble_data.json not found");
                return;
            }
            bubbleDataCache = await res.json();
            frameViews.forEach(f => { if (f.buildBubbles) f.buildBubbles(); });
            renderBubbleStrip();
            audioDirector.start();
        } catch (err) {
            console.log("[BUBBLES] fetch failed:", err);
        }
    }
    /* ==================================================================== */
    loadBubbleData();
    init();
})();

