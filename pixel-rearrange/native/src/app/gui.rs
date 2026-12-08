#[cfg(not(target_arch = "wasm32"))]
use super::DRAWING_ALPHA;

use super::GuiMode;
use super::ObamifyApp;
use crate::app::calculate;
use crate::app::calculate::ProgressMsg;
use crate::app::calculate::util::CropScale;
use crate::app::calculate::util::GenerationSettings;
use crate::app::calculate::util::SourceImg;
use crate::app::gif_recorder::GIF_FRAMERATE;
use crate::app::gif_recorder::GIF_NUM_FRAMES;
use crate::app::gif_recorder::GIF_RESOLUTION;
use crate::app::gif_recorder::GifStatus;
use crate::app::preset::Preset;
use crate::app::preset::UnprocessedPreset;
use eframe::App;
use eframe::Frame;
use egui::Color32;
use egui::Modal;
use egui::TextureHandle;
use egui::Window;
use image::buffer::ConvertBuffer;
use image::imageops;
use std::sync::Arc;
use std::sync::atomic::AtomicBool;
use std::sync::atomic::Ordering;
use uuid::Uuid;

// #[cfg(not(target_arch = "wasm32"))]
// use std::thread as wasm_thread;

#[derive(Default)]
struct GuiImageCache {
    source_preview: Option<egui::TextureHandle>,
    target_preview: Option<egui::TextureHandle>,
    overlap_preview: Option<egui::TextureHandle>,
}

const PLAYBACK_STEPS: u32 = GIF_NUM_FRAMES * (60 / GIF_FRAMERATE);

pub(crate) struct GuiState {
    started: bool,
    input_preview: [Option<TextureHandle>; 2],
    pub(super) playback_step: u32,
    pub(super) seek_step: Option<u32>,
    playback_speed: f32,
    pub(super) playback_credit: f32,
    reverse: bool,
    #[cfg(not(target_arch = "wasm32"))]
    pub last_mouse_pos: Option<(f32, f32)>,
    #[cfg(not(target_arch = "wasm32"))]
    pub drawing_color: [f32; 4],
    mode: GuiMode,
    pub animate: bool,
    //pub fps_text: String,
    show_progress_modal: Option<Uuid>,
    last_progress: f32,
    process_cancelled: Arc<AtomicBool>,
    //pub currently_processing: Option<Preset>,
    pub(super) result: Option<Preset>,
    //pub current_settings: GenerationSettings,
    configuring_generation: Option<(SourceImg, GenerationSettings, GuiImageCache)>,
    source_selection: Option<(String, SourceImg)>,
    target_selection: Option<(String, SourceImg)>,
    target_crop: CropScale,
    target_proximity: i64,
    error_message: Option<String>,
}

impl GuiState {
    #[cfg(not(target_arch = "wasm32"))]
    fn drawing_settings(&self) -> Option<GenerationSettings> {
        let (_, target) = self.target_selection.as_ref()?;
        let mut settings = GenerationSettings::default(Uuid::new_v4(), "画布".to_owned());
        settings.sidelen = calculate::drawing_process::DRAWING_CANVAS_SIZE as u32;
        settings.target_crop_scale = self.target_crop;
        settings.proximity_importance = self.target_proximity;
        settings.set_raw_target(target.clone());
        Some(settings)
    }


    pub fn default() -> GuiState {
        GuiState {
            started: false,
            input_preview: [None, None],
            playback_step: 0,
            seek_step: None,
            playback_speed: 1.0,
            playback_credit: 0.0,
            reverse: false,
            animate: true,
            //fps_text: String::new(),
            result: None,
            mode: GuiMode::Transform,
            show_progress_modal: None,
            last_progress: 0.0,
            process_cancelled: Arc::new(AtomicBool::new(false)),
            #[cfg(not(target_arch = "wasm32"))]
            last_mouse_pos: None,
            #[cfg(not(target_arch = "wasm32"))]
            drawing_color: [0.0, 0.0, 0.0, DRAWING_ALPHA],
            //currently_processing: None,
            //current_settings: GenerationSettings::default(),
            configuring_generation: None,
            source_selection: None,
            target_selection: None,
            target_crop: CropScale::identity(),
            target_proximity: 13,
            error_message: None,
        }
    }

    fn show_progress_modal(&mut self, id: Uuid) {
        self.show_progress_modal = Some(id);
        #[cfg(target_arch = "wasm32")]
        hide_icons();
    }

    fn hide_progress_modal(&mut self) {
        self.show_progress_modal = None;
        #[cfg(target_arch = "wasm32")]
        show_icons();
    }

    fn show_error(&mut self, msg: String) {
        self.error_message = Some(msg);
    }

    fn hide_error(&mut self) {
        self.error_message = None;
    }
}

#[cfg(target_arch = "wasm32")]
fn show_icons() {
    use wasm_bindgen::JsCast;
    // show .bottom-left-icons class after processing
    if let Some(document) = web_sys::window().and_then(|w| w.document()) {
        if let Some(icons) = document.query_selector(".bottom-left-icons").ok().flatten() {
            web_sys::console::log_1(&"showing icons".into());
            let _ = icons
                .dyn_ref::<web_sys::HtmlElement>()
                .map(|e| e.style().set_property("display", "flex"));
        }
    }
}

#[cfg(target_arch = "wasm32")]
fn hide_icons() {
    use wasm_bindgen::JsCast;
    // hide .bottom-left-icons class while processing
    if let Some(document) = web_sys::window().and_then(|w| w.document()) {
        if let Some(icons) = document.query_selector(".bottom-left-icons").ok().flatten() {
            web_sys::console::log_1(&"hiding icons".into());
            let _ = icons
                .dyn_ref::<web_sys::HtmlElement>()
                .map(|e| e.style().set_property("display", "none"));
        }
    }
}

impl App for ObamifyApp {
    fn update(&mut self, ctx: &egui::Context, frame: &mut Frame) {
        let Some(rs) = frame.wgpu_render_state() else {
            return;
        };

        let device = &rs.device;
        // Resize handling (match the egui "central panel" size)
        //let available = ctx.available_rect();
        // let target_size = (
        //     available.width().max(1.0) as u32,
        //     available.height().max(1.0) as u32,
        // );
        // if target_size != self.size {
        //     self.resize(rs, target_size);
        // }

        // Ensure texture is registered exactly once per allocation
        self.ensure_registered_texture(rs);

        #[cfg(target_arch = "wasm32")]
        self.ensure_worker(ctx);

        // Run GPU pipeline
        if let Some(img) = &self.preview_image {
            // show image
            let img = image::imageops::resize(
                img,
                self.size.0,
                self.size.1,
                image::imageops::FilterType::Nearest,
            );
            let rgba: image::ImageBuffer<image::Rgba<u8>, Vec<u8>> = img.convert();
            let rgba = rgba.into_raw();
            rs.queue.write_texture(
                wgpu::TexelCopyTextureInfo {
                    texture: &self.color_tex,
                    mip_level: 0,
                    origin: wgpu::Origin3d::ZERO,
                    aspect: wgpu::TextureAspect::All,
                },
                &rgba,
                wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(4 * self.size.0),
                    rows_per_image: Some(self.size.1),
                },
                wgpu::Extent3d {
                    width: self.size.0,
                    height: self.size.1,
                    depth_or_array_layers: 1,
                },
            );
        } else {
            self.run_gpu(rs);

            if self.gui.animate || self.gui.seek_step.is_some() {
                if self.gif_recorder.is_recording() {
                    if self.gif_recorder.no_inflight() {
                        if let Err(e) = self.get_color_image_data(device, &rs.queue) {
                            self.gif_recorder.status = GifStatus::Error(e.to_string());
                        }
                    }
                    match self.gif_recorder.try_write_frame() {
                        Err(e) => {
                            self.gif_recorder.status = GifStatus::Error(e.to_string());
                            self.gui.animate = false;
                        }
                        Ok(true) => {
                            for _ in 0..(60 / GIF_FRAMERATE) {
                                self.sim.update(&mut self.seeds, self.size.0);
                            }

                            self.gif_recorder.frame_count += 1;

                            if self.gif_recorder.frame_count >= GIF_NUM_FRAMES {
                                // finish recording
                                if !self.gif_recorder.finish(self.sim.name()) {
                                    // cancelled
                                    self.stop_recording_gif(device);
                                    self.rewind_playback(device, &rs.queue);
                                }

                                self.gui.animate = false;
                            } else {
                                // queue next frame
                                if let Err(e) = self.get_color_image_data(device, &rs.queue) {
                                    self.gif_recorder.status = GifStatus::Error(e.to_string());
                                }
                            }
                        }

                        Ok(false) => { /* not ready yet */ }
                    }
                } else if matches!(self.gui.mode, GuiMode::Draw) {
                    self.sim.settle_drawing(
                        &mut self.seeds,
                        self.size.0,
                        ctx.input(|input| input.stable_dt),
                    );
                } else if let Some(target) = self.gui.seek_step {
                    let advance = target.saturating_sub(self.gui.playback_step).min(12);
                    self.advance_playback(advance);
                    if self.gui.playback_step == target {
                        self.gui.seek_step = None;
                    }
                } else {
                    self.gui.playback_credit = (self.gui.playback_credit
                        + ctx.input(|input| input.stable_dt).min(0.1) * 60.0
                            * self.gui.playback_speed).min(12.0);
                    let advance = self.gui.playback_credit as u32;
                    self.gui.playback_credit -= advance as f32;
                    self.advance_playback(advance);
                    if self.gui.playback_step == PLAYBACK_STEPS {
                        self.gui.animate = false;
                    }
                }
                rs.queue
                    .write_buffer(&self.seed_buf, 0, bytemuck::cast_slice(&self.seeds));
            }
        }

        // let dt = self.prev_frame_time.elapsed();
        // self.prev_frame_time = std::time::Instant::now();
        // self.gui.fps_text = format!(
        //     "{:5.2} ms/frame (~{:06.0} FPS)",
        //     dt.as_secs_f64() * 1000.0,
        //     1.0 / dt.as_secs_f64()
        // );

        let screen_width = ctx.available_rect().width();
        let is_landscape = screen_width > ctx.available_rect().height();
        let mobile_layout = screen_width < 750.0;

        let baseline_zoom = if is_landscape { 1.4_f32 } else { 1.0_f32 };

        egui::TopBottomPanel::top("top").show(ctx, |ui| {
            ui.ctx().set_zoom_factor(baseline_zoom);
            ui.allocate_ui_with_layout(
                egui::vec2(ui.available_width(), 0.0),
                if !mobile_layout {
                    egui::Layout::left_to_right(egui::Align::Min).with_main_wrap(true)
                } else {
                    egui::Layout::top_down(egui::Align::Min)
                },
                |ui| {
                    match self.gui.mode {
                        #[cfg(not(target_arch = "wasm32"))]
                        GuiMode::Draw => {
                            ui.horizontal_wrapped(|ui| {
                                if ui.button("清空画布").clicked() {
                                    self.start_drawing(device);
                                }
                                if ui.button("返回重排").clicked() {
                                    self.current_drawing_id.fetch_add(1, Ordering::Relaxed);
                                    self.drawing_rx = None;
                                    self.gui.mode = GuiMode::Transform;
                                    self.gui.animate = false;
                                    self.rewind_playback(device, &rs.queue);
                                }
                            });

                            if let Some(rx) = &self.drawing_rx {
                                if let Ok(msg) = rx.try_recv() {
                                    match msg {
                                        ProgressMsg::UpdateAssignments(assignments) =>
                                            self.sim.set_assignments(assignments, self.size.0),
                                        ProgressMsg::Error(err) => self.gui.show_error(err),
                                        _ => {}
                                    }
                                }
                            }
                        }

                        GuiMode::Transform => {
                            if !self.gui.started {
                                return;
                            }
                            ui.horizontal_wrapped(|ui| {
                                self.image_selection_controls(ui);
                                #[cfg(not(target_arch = "wasm32"))]
                                self.drawing_button(ui, device);
                            });
                            if self.gui.result.is_none() || matches!(self.gui.mode, GuiMode::Draw) { return; }
                            ui.horizontal_wrapped(|ui| {
                                if ui
                                    .add_enabled(
                                        !self.gui.animate,
                                        egui::Button::new("播放动画"), //.fill(egui::Color32::from_rgb(47, 92, 34)),
                                    )
                                    .clicked()
                                {
                                    self.rewind_playback(device, &rs.queue);
                                    self.gui.animate = true;
                                }
                                if ui
                                    .add_enabled(
                                        self.gui.result.is_some(),
                                        egui::Button::new("切换方向"),
                                    )
                                    .clicked()
                                {
                                    self.gui.reverse = !self.gui.reverse;
                                    self.rewind_playback(device, &rs.queue);
                                    self.gui.animate = true;
                                }
                                if ui.button("重置动画").clicked() {
                                    self.rewind_playback(device, &rs.queue);
                                    self.gui.animate = false;
                                }
                            });
                            if self.gui.result.is_some() {
                                ui.horizontal_wrapped(|ui| {
                                    let mut step = self.gui.seek_step.unwrap_or(self.gui.playback_step);
                                    if ui.add(egui::Slider::new(&mut step, 0..=PLAYBACK_STEPS)
                                        .text("播放进度")
                                        .custom_formatter(|value, _| format!("{:.0}%", value * 100.0 / PLAYBACK_STEPS as f64))).changed() {
                                        if step < self.gui.playback_step {
                                            self.rewind_playback(device, &rs.queue);
                                        }
                                        self.gui.seek_step = Some(step);
                                        self.gui.animate = false;
                                    }
                                    ui.add(egui::Slider::new(&mut self.gui.playback_speed, 0.25..=3.0)
                                        .step_by(0.25).suffix("×").text("播放速度"));
                                });
                            }
                            ui.separator();

                            if ui.add_enabled(self.gui.result.is_some(), egui::Button::new("导出 GIF")).clicked() {
                                self.gif_recorder.speed = self.gui.playback_speed;
                                self.gif_recorder.status = GifStatus::Recording;
                                self.gif_recorder.encoder = None;
                                if let Err(err) = self
                                    .gif_recorder
                                    .init_encoder(self.colors.read().unwrap().as_ref())
                                {
                                    self.gif_recorder.status = GifStatus::Error(err.to_string());
                                } else {
                                    self.resize_textures(
                                        device,
                                        (GIF_RESOLUTION, GIF_RESOLUTION),
                                        false,
                                    );
                                    self.rewind_playback(device, &rs.queue);
                                    self.gui.animate = true;
                                }
                            }


                        }
                    }
                },
            );
        });
        if !self.gui.started && self.gui.configuring_generation.is_none() && matches!(self.gui.mode, GuiMode::Transform) {
            Window::new("选择图片")
                .anchor(egui::Align2::CENTER_CENTER, [0.0, 0.0])
                .resizable(false)
                .collapsible(false)
                .movable(false)
                .show(ctx, |ui| {
                    ui.horizontal_wrapped(|ui| {
                        self.image_selection_controls(ui);
                        #[cfg(not(target_arch = "wasm32"))]
                        self.drawing_button(ui, device);
                    });
                    ui.horizontal(|ui| {
                        for preview in self.gui.input_preview.iter().flatten() {
                            let size = preview.size_vec2();
                            let scale = (170.0 / size.x.max(size.y)).min(1.0);
                            ui.image((preview.id(), size * scale));
                        }
                    });
                });
        }
        if self.gui.configuring_generation.is_some() {
            Window::new("裁剪与对齐")
                .max_width(screen_width.min(590.0) * 0.9)
                .vscroll(true)
                //.max_height(500.0)
                .resizable(false)
                .collapsible(false)
                .movable(false)
                .anchor(egui::Align2::CENTER_CENTER, [0.0, 0.0])
                .show(ctx, |ui| {
                    //ctx.set_zoom_factor((screen_width / 400.0).max(1.0) * baseline_zoom);
                    // ui.set_width((screen_width * 0.9).min(400.0));
                    // ui.set_max_height(500.0);
                    let max_w = ui.available_width();
                    ui.allocate_ui_with_layout(
                        egui::vec2(max_w, 0.0),
                        egui::Layout::top_down(egui::Align::Center),
                        |ui| {
                            ui.set_max_width(max_w);
                            // ui.add(egui::Label::new(
                            //     egui::RichText::new("裁剪与对齐")
                            //         .heading()
                            //         .strong(),
                            // ));
                            // ui.separator();
                            ui.allocate_ui_with_layout(
                                egui::vec2(max_w, 0.0),
                                egui::Layout::left_to_right(egui::Align::Center)
                                    .with_main_wrap(true),
                                |ui| {
                                    ui.label("名称");
                                    if let Some((_, settings, _)) =
                                        self.gui.configuring_generation.as_mut()
                                    {
                                        ui.text_edit_singleline(&mut settings.name);
                                    }
                                },
                            );

                            ui.separator();

                            let mut change_source = false;
                            let mut change_target = false;

                            ui.allocate_ui_with_layout(
                                egui::vec2(max_w, 0.0),
                                egui::Layout::left_to_right(egui::Align::Center)
                                    .with_main_wrap(true)
                                    .with_main_justify(true),
                                |ui| {
                                    ui.set_max_width(max_w);
                                    if let Some((source_img, settings, cache)) =
                                        self.gui.configuring_generation.as_mut()
                                    {
                                        change_source = image_crop_gui(
                                            "源图",
                                            ui,
                                            source_img,
                                            &mut settings.source_crop_scale,
                                            &mut cache.source_preview,
                                        );
                                        {
                                            // ./arrow-right.svg
                                            ui.vertical(|ui| {
                                                ui.label("叠加预览");
                                                image_overlap_preview(
                                                    "叠加预览",
                                                    ui,
                                                    settings,
                                                    cache,
                                                    source_img,
                                                    &settings.get_raw_target(),
                                                    0.5,
                                                );

                                                ui.add(
                                                    egui::Image::new(egui::include_image!(
                                                        "./arrow-right.svg"
                                                    ))
                                                    .max_size(egui::vec2(50.0, 50.0)),
                                                );
                                            });
                                        }

                                        change_target = image_crop_gui(
                                            "目标图",
                                            ui,
                                            &settings.get_raw_target(),
                                            &mut settings.target_crop_scale,
                                            &mut cache.target_preview,
                                        );
                                    }
                                },
                            );

                            if change_source {
                                prompt_image(
                                    "选择源图",
                                    self,
                                    |_, mut img: SourceImg, app: &mut ObamifyApp| {
                                        img = ensure_reasonable_size(img);
                                        if let Some((src, _, cache)) =
                                            &mut app.gui.configuring_generation
                                        {
                                            *src = img;
                                            cache.source_preview = None;
                                        }
                                    },
                                );
                            } else if change_target {
                                prompt_image(
                                    "选择目标图",
                                    self,
                                    |_, mut img: SourceImg, app: &mut ObamifyApp| {
                                        img = ensure_reasonable_size(img);
                                        if let Some((_, settings, cache)) =
                                            &mut app.gui.configuring_generation
                                        {
                                            settings.set_raw_target(img);
                                            cache.target_preview = None;
                                        }
                                    },
                                );
                            }

                            ui.separator();

                            if let Some((_img, settings, _)) =
                                self.gui.configuring_generation.as_mut()
                            {
                                egui::CollapsingHeader::new("高级设置")
                                    .default_open(false)
                                    .show(ui, |ui| {
                                        ui.allocate_ui_with_layout(
                                            egui::vec2(max_w, 0.0),
                                            egui::Layout::top_down(egui::Align::Min),
                                            |ui| {
                                                let slider_w = ui.available_width().min(260.0);
                                                ui.add_sized(
                                                    [slider_w, 20.0],
                                                    egui::Slider::new(
                                                        &mut settings.sidelen,
                                                        64..=256,
                                                    )
                                                    .text("网格边长"),
                                                );

                                                let slider_w = ui.available_width().min(260.0);
                                                ui.add_sized(
                                                    [slider_w, 20.0],
                                                    egui::Slider::new(
                                                        &mut settings.proximity_importance,
                                                        0..=50,
                                                    )
                                                    .text("位置权重"),
                                                );

                                                let mut algorithm = match settings.algorithm {
                                                    calculate::util::Algorithm::Optimal => {
                                                        "最优匹配"
                                                    }
                                                    calculate::util::Algorithm::Genetic => {
                                                        "快速匹配"
                                                    }
                                                };

                                                egui::ComboBox::from_id_salt("algorithm_select")
                                                    .selected_text(algorithm)
                                                    .show_ui(ui, |ui| {
                                                        if ui.button("最优匹配").clicked()
                                                        {
                                                            algorithm = "最优匹配";
                                                            settings.algorithm =
                                                                calculate::util::Algorithm::Optimal;
                                                        }
                                                        if ui.button("快速匹配").clicked() {
                                                            algorithm = "快速匹配";
                                                            settings.algorithm =
                                                                calculate::util::Algorithm::Genetic;
                                                        }
                                                    });
                                            },
                                        );
                                    });
                            }
                            ui.separator();
                            ui.horizontal_wrapped(|ui| {
                                if ui
                                    .add_sized([130.0, 36.0], egui::Button::new(egui::RichText::new("开始重排").size(17.0).strong()))
                                    .clicked()
                                {
                                    if let Some((img, settings, _)) =
                                        self.gui.configuring_generation.take()
                                    {
                                        self.gui.started = true;
                                        self.gui.target_crop = settings.target_crop_scale;
                                        self.gui.target_proximity = settings.proximity_importance;
                                        if let Some((_, target)) = &mut self.gui.target_selection {
                                            *target = settings.get_raw_target();
                                        }
                                        self.gui.show_progress_modal(settings.id);

                                        self.gui
                                            .process_cancelled
                                            .store(false, std::sync::atomic::Ordering::Relaxed);

                                        let unprocessed = UnprocessedPreset {
                                            name: settings.name.clone(),
                                            width: img.width(),
                                            height: img.height(),
                                            source_img: img.into_raw(),
                                        };

                                        #[cfg(target_arch = "wasm32")]
                                        {
                                            self.start_job(unprocessed, settings);
                                        }

                                        #[cfg(not(target_arch = "wasm32"))]
                                        {
                                            std::thread::spawn({
                                                let tx = self.progress_tx.clone();
                                                let cancelled = self.gui.process_cancelled.clone();
                                                move || {
                                                    let result = calculate::process(
                                                        unprocessed,
                                                        settings,
                                                        &mut tx.clone(),
                                                        cancelled,
                                                    );
                                                    if let Err(err) = result {
                                                        tx.send(ProgressMsg::Error(
                                                            err.to_string(),
                                                        ))
                                                        .ok();
                                                    }
                                                }
                                            });
                                        }
                                    }
                                }
                                if ui.button("取消").clicked() {
                                    self.gui.configuring_generation = None;
                                    #[cfg(target_arch = "wasm32")]
                                    show_icons();
                                }
                            });
                        },
                    );
                });
        }

        if let Some(progress_id) = self.gui.show_progress_modal {
            Window::new(progress_id.to_string())
                .title_bar(false)
                .collapsible(false)
                .movable(false)
                .resizable(false)
                .anchor(egui::Align2::CENTER_BOTTOM, (0.0, 0.0))
                .show(ctx, |ui| {
                    let processing_label_message = "正在匹配…";
                    ui.vertical(|ui| {
                        ui.set_min_width(ui.available_width().min(400.0));
                        while let Some(msg) = self.get_latest_msg() {
                            match msg {
                                ProgressMsg::Done(new_preset) => {
                                    self.preview_image = None;
                                    self.gui.result = Some(new_preset);
                                    self.rewind_playback(device, &rs.queue);
                                    self.gui.animate = true;
                                    self.gui.hide_progress_modal();
                                    ui.close();
                                    break;
                                }
                                ProgressMsg::Progress(p) => {
                                    self.gui.last_progress = p;
                                }
                                ProgressMsg::Error(err) => {
                                    ui.label(format!("错误：{}", err));
                                    if ui.button("关闭").clicked() {
                                        ui.close();
                                    }
                                }
                                ProgressMsg::UpdatePreview {
                                    width,
                                    height,
                                    data,
                                } => {
                                    let image = image::ImageBuffer::from_vec(width, height, data);
                                    self.preview_image = image;
                                }
                                ProgressMsg::Cancelled => {
                                    self.preview_image = None;
                                    self.gui.hide_progress_modal();
                                    ui.close();
                                }
                                ProgressMsg::UpdateAssignments(assignments) => {
                                    self.sim.set_assignments(assignments, self.size.0)
                                }
                            }
                        }

                        if self.gui.process_cancelled.load(Ordering::Relaxed) {
                            ui.label("正在取消…");
                        } else if self.gui.last_progress == 0.0 {
                            ui.label("正在准备…");
                        } else {
                            ui.label(processing_label_message);
                        }
                        ui.add(egui::ProgressBar::new(self.gui.last_progress).show_percentage());

                        ui.horizontal(|ui| {
                            if ui.button("取消").clicked() {
                                #[cfg(target_arch = "wasm32")]
                                {
                                    if let Some(w) = &self.worker {
                                        w.terminate();
                                    }
                                    self.worker = None;
                                    self.preview_image = None;
                                    self.gui.hide_progress_modal();
                                    ui.close();
                                }
                                self.gui.process_cancelled.store(true, Ordering::Relaxed);
                                self.gui.last_progress = 0.0;
                            }
                        })
                    });
                });
        } else if !self.gif_recorder.not_recording() {
            Modal::new("recording_progress".into()).show(ctx, |ui| {
                match self.gif_recorder.status.clone() {
                    GifStatus::Recording => {
                        ui.label("正在录制 GIF…");
                        if ui.button("取消").clicked() {
                            self.stop_recording_gif(device);
                                    self.rewind_playback(device, &rs.queue);
                            self.gui.animate = false;
                        }
                    }

                    GifStatus::Error(err) => {
                        ui.label(format!("错误：{}", err));
                        ui.horizontal(|ui| {
                            if ui.button("关闭").clicked() {
                                self.stop_recording_gif(device);
                                    self.rewind_playback(device, &rs.queue);
                            }
                        });
                    }
                    #[cfg(not(target_arch = "wasm32"))]
                    GifStatus::Complete(path) => {
                        ui.label("GIF 已保存");
                        ui.horizontal(|ui| {
                            if ui.button("打开文件").clicked() {
                                opener::reveal(path).ok();
                            }
                            if ui.button("关闭").clicked() {
                                self.stop_recording_gif(device);
                                    self.rewind_playback(device, &rs.queue);
                            }
                        });
                    }
                    #[cfg(target_arch = "wasm32")]
                    GifStatus::Complete => {
                        // save opens dialog automatically
                        self.stop_recording_gif(device);
                                    self.rewind_playback(device, &rs.queue);
                    }
                    GifStatus::None => unreachable!(),
                }
            });
        }
        if let Some(err) = &self.gui.error_message {
            let mut close = false;
            Window::new("错误")
                .collapsible(false)
                .movable(true)
                .resizable(false)
                .anchor(egui::Align2::CENTER_CENTER, [0.0, 0.0])
                .show(ctx, |ui| {
                    ui.label(err);
                    if ui.button("关闭").clicked() {
                        close = true;
                    }
                });
            if close {
                self.gui.hide_error();
            }
        }
        egui::CentralPanel::default()
            .frame(egui::Frame::new())
            .show(ctx, |ui| {
                ui.with_layout(
                    egui::Layout::centered_and_justified(egui::Direction::TopDown),
                    |ui| {
                        if self.gui.result.is_none() && self.preview_image.is_none() && matches!(self.gui.mode, GuiMode::Transform) {
                            return;
                        }
                        if let Some(id) = self.egui_tex_id {
                            let full = ui.available_size();
                            let aspect = self.size.0 as f32 / self.size.1 as f32;
                            let desired = full.x.min(full.y) * egui::vec2(1.0, aspect);
                            ui.add(egui::Image::new((id, desired)).maintain_aspect_ratio(true));

                            #[cfg(not(target_arch = "wasm32"))]
                            if matches!(self.gui.mode, GuiMode::Draw) {
                                self.handle_drawing(ctx, device, ui, aspect);
                            }
                        } else {
                            ui.colored_label(Color32::LIGHT_RED, "画面准备中");
                        }
                    },
                );
            });
        #[cfg(not(target_arch = "wasm32"))]
        if matches!(self.gui.mode, GuiMode::Draw) {
            let number_keys = [
                egui::Key::Num1,
                egui::Key::Num2,
                egui::Key::Num3,
                egui::Key::Num4,
                egui::Key::Num5,
            ];

            // DBECEE,383232, 6B5E57,D49976

            let colors = [
                ("black", 0x000000),
                ("a", 0x86d9e3),
                ("b", 0x383232),
                ("c", 0xD49976),
                ("d", 0x793025),
            ];

            for (idx, (_name, color)) in colors.iter().enumerate() {
                if ctx.input(|i| i.key_pressed(number_keys[idx])) {
                    let hex = *color;
                    let r = ((hex >> 16) & 0xFF) as f32 / 255.0;
                    let g = ((hex >> 8) & 0xFF) as f32 / 255.0;
                    let b = (hex & 0xFF) as f32 / 255.0;
                    let a = 0.5;

                    self.gui.drawing_color = [r, g, b, a];
                }
            }
            // show selected drawing color
            egui::Area::new("drawing_color".into())
                .anchor(egui::Align2::LEFT_TOP, egui::vec2(10.0, 30.0))
                .show(ctx, |ui| {
                    let rect_size = 30.0;
                    let (rect, _resp) = ui.allocate_exact_size(
                        egui::vec2(rect_size, rect_size),
                        egui::Sense::hover(),
                    );
                    let color = egui::Color32::from_rgba_unmultiplied(
                        (self.gui.drawing_color[0] * 255.0) as u8,
                        (self.gui.drawing_color[1] * 255.0) as u8,
                        (self.gui.drawing_color[2] * 255.0) as u8,
                        255,
                    );
                    ui.painter().rect_filled(rect, 15.0, color);
                    if ui.is_rect_visible(rect) {
                        ui.painter().rect_stroke(
                            rect,
                            15.0,
                            (2.0, egui::Color32::WHITE),
                            egui::StrokeKind::Inside,
                        );
                    }

                    // Keep the picker visible while hovering either the main swatch or the picker area.
                    let spacing = 10.0;
                    let btn_size = rect_size / 2.0;
                    let gap = 4.0;

                    // Layout picker row next to the swatch, vertically centered.
                    let n_buttons = colors.len() as f32;
                    let picker_width = n_buttons * btn_size + (n_buttons - 1.0).max(0.0) * gap;
                    let picker_min =
                        rect.min + egui::vec2(rect_size + spacing, (rect_size - btn_size) * 0.5);
                    let picker_rect = egui::Rect::from_min_size(
                        rect.min,
                        egui::vec2(picker_width + rect_size + spacing, rect_size),
                    );

                    // Decide visibility purely from pointer position to avoid z-order flicker.
                    let pointer_pos = ctx.input(|i| i.pointer.hover_pos());
                    let show_picker = ui.is_rect_visible(rect)
                        && pointer_pos.is_some_and(|p| rect.contains(p) || picker_rect.contains(p));

                    // Global visibility animation driver
                    let base_t = ui
                        .ctx()
                        .animate_bool(egui::Id::new("color_picker_visible"), show_picker);

                    // Helpers
                    let saturate = |x: f32| x.clamp(0.0, 1.0);
                    let smoothstep = |x: f32| {
                        let x = saturate(x);
                        x * x * (3.0 - 2.0 * x)
                    };

                    // Start position = centered under the main swatch so buttons "emerge" from it
                    let start_pos = egui::pos2(
                        rect.min.x + (rect_size - btn_size) * 0.5,
                        rect.min.y + (rect_size - btn_size) * 0.5,
                    );

                    // Per-button stagger
                    let per_btn_delay = 0.08_f32;
                    // Ensure the last button still reaches t=1 when base_t=1
                    let total_stagger = (n_buttons - 1.0).max(0.0) * per_btn_delay;
                    let denom = (1.0 - total_stagger).max(1e-6);

                    for (idx, (_name, hex)) in colors.iter().enumerate() {
                        let rgba = {
                            let r = ((hex >> 16) & 0xFF) as f32 / 255.0;
                            let g = ((hex >> 8) & 0xFF) as f32 / 255.0;
                            let b = (hex & 0xFF) as f32 / 255.0;
                            let a = DRAWING_ALPHA;
                            [r, g, b, a]
                        };
                        let i = idx as f32;

                        // Staggered progress for each button; normalized so the last also reaches 1.0
                        let raw = (base_t - per_btn_delay * i) / denom;
                        let t_i = smoothstep(raw);

                        // Only draw while animating or visible to avoid early reveal
                        if t_i <= 0.001 {
                            continue;
                        }

                        // Target position to the right of the swatch
                        let end_pos = egui::pos2(picker_min.x + i * (btn_size + gap), picker_min.y);

                        // Interpolate from under the swatch to the target
                        let pos = egui::pos2(
                            egui::lerp(start_pos.x..=end_pos.x, t_i),
                            egui::lerp(start_pos.y..=end_pos.y, t_i),
                        );

                        egui::Area::new(egui::Id::new(format!("color_picker_btn_{idx}")))
                            .fixed_pos(pos)
                            .show(ctx, |ui| {
                                let (btn_rect, btn_resp) = ui.allocate_exact_size(
                                    egui::vec2(btn_size, btn_size),
                                    egui::Sense::click(),
                                );

                                // Fade with the slide
                                let a = (255.0 * t_i) as u8;
                                let color32 = egui::Color32::from_rgba_unmultiplied(
                                    (rgba[0] * 255.0) as u8,
                                    (rgba[1] * 255.0) as u8,
                                    (rgba[2] * 255.0) as u8,
                                    a,
                                );

                                ui.painter().rect_filled(btn_rect, 15.0 / 2.0, color32);
                                if ui.is_rect_visible(btn_rect) {
                                    ui.painter().rect_stroke(
                                        btn_rect,
                                        15.0 / 2.0,
                                        (
                                            2.0,
                                            egui::Color32::from_rgba_unmultiplied(255, 255, 255, a),
                                        ),
                                        egui::StrokeKind::Inside,
                                    );
                                }

                                if btn_resp.clicked() {
                                    self.gui.drawing_color = rgba;
                                }
                            });
                    }
                });
        }

        // continuous repaint for animation
        ctx.request_repaint();
        self.frame_count += 1;
    }
}

impl ObamifyApp {
    fn advance_playback(&mut self, steps: u32) {
        let steps = steps.min(PLAYBACK_STEPS - self.gui.playback_step);
        for _ in 0..steps {
            self.sim.update(&mut self.seeds, self.size.0);
        }
        self.gui.playback_step += steps;
    }

    fn rewind_playback(&mut self, device: &wgpu::Device, queue: &wgpu::Queue) {
        self.reset_sim(device);
        if self.gui.reverse {
            self.sim.switch();
            self.sim.place_at_start(&mut self.seeds);
            queue.write_buffer(&self.seed_buf, 0, bytemuck::cast_slice(&self.seeds));
        }
        self.gui.playback_step = 0;
        self.gui.seek_step = None;
        self.gui.playback_credit = 0.0;
    }

    #[cfg(not(target_arch = "wasm32"))]
    fn drawing_button(&mut self, ui: &mut egui::Ui, device: &wgpu::Device) {
        let ready = self.gui.target_selection.is_some()
            && self.gui.configuring_generation.is_none()
            && self.gui.show_progress_modal.is_none()
            && self.gif_recorder.not_recording();
        if ui.add_enabled(ready, egui::Button::new(egui::RichText::new("画图").size(17.0).strong())
            .min_size(egui::vec2(86.0, 36.0)))
            .on_disabled_hover_text("请先选择目标图")
            .clicked()
        {
            self.start_drawing(device);
        }
    }

    #[cfg(not(target_arch = "wasm32"))]
    fn start_drawing(&mut self, device: &wgpu::Device) {
        let Some(settings) = self.gui.drawing_settings() else { return };
        self.gui.mode = GuiMode::Draw;
        self.gui.last_mouse_pos = None;
        self.gui.seek_step = None;
        self.init_canvas(device, settings);
    }

    fn open_alignment(&mut self) {
        let (Some((name, source)), Some((_, target))) =
            (&self.gui.source_selection, &self.gui.target_selection)
        else { return };
        let mut settings = GenerationSettings::default(Uuid::new_v4(), name.clone());
        settings.set_raw_target(target.clone());
        settings.target_crop_scale = self.gui.target_crop;
        settings.proximity_importance = self.gui.target_proximity;
        self.gui.configuring_generation = Some((source.clone(), settings, GuiImageCache::default()));
        #[cfg(target_arch = "wasm32")]
        hide_icons();
    }

    fn image_selection_controls(&mut self, ui: &mut egui::Ui) {
        let source_label = if self.gui.source_selection.is_some() {
            "更换源图"
        } else {
            "选择源图"
        };
        if ui
            .add_sized([106.0, 36.0], egui::Button::new(egui::RichText::new(source_label).size(17.0).strong()))
            .on_hover_text(self.gui.source_selection.as_ref().map_or("尚未选图", |(name, _)| name))
            .clicked()
        {
            let ctx = ui.ctx().clone();
            prompt_image("选择源图", self, move |name, img, app| {
                let img = ensure_reasonable_size(img);
                app.gui.input_preview[0] = Some(ctx.load_texture(
                    "source-input", egui::ColorImage::from_rgb(
                        [img.width() as usize, img.height() as usize], img.as_raw()),
                    egui::TextureOptions::LINEAR,
                ));
                app.gui.source_selection = Some((name, img));
                if !app.gui.started { app.open_alignment(); }
            });
        }
        let target_label = if self.gui.target_selection.is_some() {
            "更换目标图"
        } else {
            "选择目标图"
        };
        if ui
            .add_sized([106.0, 36.0], egui::Button::new(egui::RichText::new(target_label).size(17.0).strong()))
            .on_hover_text(self.gui.target_selection.as_ref().map_or("尚未选图", |(name, _)| name))
            .clicked()
        {
            let ctx = ui.ctx().clone();
            prompt_image("选择目标图", self, move |name, img, app| {
                let img = ensure_reasonable_size(img);
                app.gui.input_preview[1] = Some(ctx.load_texture(
                    "target-input", egui::ColorImage::from_rgb(
                        [img.width() as usize, img.height() as usize], img.as_raw()),
                    egui::TextureOptions::LINEAR,
                ));
                app.gui.target_selection = Some((name, img));
                app.gui.target_crop = CropScale::identity();
                if !app.gui.started { app.open_alignment(); }
            });
        }
        if self.gui.source_selection.is_some() && self.gui.target_selection.is_some()
            && ui.add_sized([116.0, 36.0], egui::Button::new(egui::RichText::new("裁剪与对齐").size(17.0).strong())).clicked()
        {
            self.open_alignment();
        }
    }
}

fn prompt_image(
    title: &'static str,
    app: &mut ObamifyApp,
    callback: impl FnOnce(String, image::RgbImage, &mut ObamifyApp) + 'static,
) {
    #[cfg(target_arch = "wasm32")]
    {
        use wasm_bindgen_futures::spawn_local;
        let app_ptr: *mut ObamifyApp = app;

        spawn_local(async move {
            if let Some(handle) = rfd::AsyncFileDialog::new()
                .set_title(title)
                .add_filter("图片文件", &["png", "jpg", "jpeg", "webp"])
                .pick_file()
                .await
            {
                let name = get_default_preset_name(handle.file_name());
                let data = handle.read().await;
                match image::load_from_memory(&data) {
                    Ok(img) => unsafe {
                        if let Some(app) = app_ptr.as_mut() {
                            callback(name, img.to_rgb8(), app);
                        }
                    },
                    Err(e) => unsafe {
                        if let Some(app) = app_ptr.as_mut() {
                            app.gui.show_error(format!("读取图片失败：{}", e));
                        }
                    },
                }
            }
        });
    }

    #[cfg(not(target_arch = "wasm32"))]
    {
        if let Some(file) = rfd::FileDialog::new()
            .set_title(title)
            .add_filter("图片文件", &["png", "jpg", "jpeg", "webp"])
            .pick_file()
        {
            let name =
                get_default_preset_name(file.file_name().unwrap().to_string_lossy().to_string());

            match decode_image(&file) {
                Ok(img) => callback(name, img.to_rgb8(), app),
                Err(e) => app.gui.show_error(format!("读取图片失败：{}", e)),
            }
        }
    }
}

#[cfg(not(target_arch = "wasm32"))]
fn decode_image(path: &std::path::Path) -> image::ImageResult<image::DynamicImage> {
    image::ImageReader::new(std::io::BufReader::new(std::fs::File::open(path)?))
        .with_guessed_format()?
        .decode()
}

#[cfg(all(test, not(target_arch = "wasm32")))]
#[test]
fn image_decoding_uses_content_when_extensions_are_wrong() {
    let path = std::env::temp_dir().join(format!("obamify-{}.png", Uuid::new_v4()));
    let sample = image::RgbImage::from_pixel(9, 5, image::Rgb([50, 80, 100]));
    sample.save_with_format(&path, image::ImageFormat::Jpeg).unwrap();
    let result = decode_image(&path);
    std::fs::remove_file(path).unwrap();
    let decoded = result.unwrap();
    assert_eq!((decoded.width(), decoded.height()), (9, 5));
}

fn ensure_reasonable_size(img: SourceImg) -> SourceImg {
    let max_side = 512;
    let (w, h) = img.dimensions();
    if w <= max_side && h <= max_side {
        return img;
    }
    let scale = (max_side as f32 / w as f32).min(max_side as f32 / h as f32);
    let new_w = ((w as f32 * scale).round() as u32).max(1);
    let new_h = ((h as f32 * scale).round() as u32).max(1);

    image::imageops::resize(&img, new_w, new_h, image::imageops::FilterType::Lanczos3)
}

fn image_overlap_preview(
    arg: &str,
    ui: &mut egui::Ui,
    settings: &GenerationSettings,
    cache: &mut GuiImageCache,
    source_img: &SourceImg,
    get_raw_target: &SourceImg,
    blend: f32,
) {
    let tex = if cache.overlap_preview.is_none()
        || cache.source_preview.is_none()
        || cache.target_preview.is_none()
    {
        let src_img = settings.source_crop_scale.apply(source_img, 64);
        let tgt_img = settings.target_crop_scale.apply(get_raw_target, 64);
        let blended = blend_rgb_images(&src_img, &tgt_img, blend);
        let p = ui.ctx().load_texture(
            arg,
            egui::ColorImage::from_rgb([64, 64], blended.as_raw()),
            egui::TextureOptions::LINEAR,
        );
        cache.overlap_preview = Some(p.clone());
        p
    } else {
        cache.overlap_preview.as_ref().unwrap().clone()
    };
    ui.add(egui::Image::from_texture(&tex));
}

fn image_crop_gui(
    name: &'static str,
    ui: &mut egui::Ui,
    img: &SourceImg,
    crop_scale: &mut CropScale,
    cache: &mut Option<TextureHandle>,
) -> bool {
    let mut open_file_dialog = false;
    ui.vertical(|ui| {
        let tex = match &cache {
            None => {
                let p = ui.ctx().load_texture(
                    name,
                    egui::ColorImage::from_rgb([128, 128], crop_scale.apply(img, 128).as_raw()),
                    egui::TextureOptions::LINEAR,
                );
                *cache = Some(p.clone());
                p
            }
            Some(t) => t.clone(),
        };
        ui.add(egui::Image::from_texture(&tex));
        if ui.button(format!("更换{name}")).clicked() {
            open_file_dialog = true;
        }
        // crop sliders
        ui.vertical(|ui| {
            let values = *crop_scale;
            ui.checkbox(&mut crop_scale.contain, "完整显示（留边）");
            let slider_w = ui.available_width().min(260.0);

            ui.add_sized(
                [slider_w, 20.0],
                egui::Slider::new(&mut crop_scale.scale, 1.0..=5.0)
                    .show_value(false)
                    .text("缩放"),
            );
            ui.add_sized(
                [slider_w, 20.0],
                egui::Slider::new(&mut crop_scale.x, -1.0..=1.0)
                    .show_value(false)
                    .text("水平位置"),
            );
            ui.add_sized(
                [slider_w, 20.0],
                egui::Slider::new(&mut crop_scale.y, -1.0..=1.0)
                    .show_value(false)
                    .text("垂直位置"),
            );

            if values != *crop_scale {
                *cache = None; // force reload
            }
        });
    });

    open_file_dialog
}

fn get_default_preset_name(mut n: String) -> String {
    let mut name = {
        if let Some(dot) = n.rfind('.') {
            if dot > 0 {
                n.truncate(dot);
            }
        }
        if n.is_empty() {
            "未命名".to_owned()
        } else {
            n
        }
    };
    if name.chars().count() > 20 {
        name = name.chars().take(20).collect();
    }
    name
}

// fn blend_rgb_images(a: &image::RgbImage, b: &image::RgbImage, alpha: f32) -> image::RgbImage {
//     assert_eq!(
//         a.dimensions(),
//         b.dimensions(),
//         "Images must have same dimensions"
//     );
//     let (w, h) = a.dimensions();
//     let alpha = alpha.clamp(0.0, 1.0);
//     let inv = 1.0 - alpha;
//     let mut out = image::RgbImage::new(w, h);
//     for y in 0..h {
//         for x in 0..w {
//             let pa = a.get_pixel(x, y);
//             let pb = b.get_pixel(x, y);
//             let r = (pa[0] as f32 * inv + pb[0] as f32 * alpha).round() as u8;
//             let g = (pa[1] as f32 * inv + pb[1] as f32 * alpha).round() as u8;
//             let bch = (pa[2] as f32 * inv + pb[2] as f32 * alpha).round() as u8;
//             out.put_pixel(x, y, image::Rgb([r, g, bch]));
//         }
//     }
//     out
// }

pub fn blend_rgb_images(a: &SourceImg, b: &SourceImg, alpha: f32) -> SourceImg {
    assert_eq!(
        a.dimensions(),
        b.dimensions(),
        "Images must have same dimensions"
    );

    let (w, h) = a.dimensions();
    let k = alpha.clamp(0.0, 1.0);
    let sigma = 1.5;
    let a_blur = imageops::blur(a, sigma);
    let b_blur = imageops::blur(b, sigma);

    let mut out = SourceImg::new(w, h);

    for y in 0..h {
        for x in 0..w {
            let pa = a.get_pixel(x, y);
            let pb = b.get_pixel(x, y);
            let ga = a_blur.get_pixel(x, y);
            let gb = b_blur.get_pixel(x, y);

            let l0 = 0.5 * (ga[0] as f32 + gb[0] as f32);
            let l1 = 0.5 * (ga[1] as f32 + gb[1] as f32);
            let l2 = 0.5 * (ga[2] as f32 + gb[2] as f32);

            let ha0 = pa[0] as f32 - ga[0] as f32;
            let ha1 = pa[1] as f32 - ga[1] as f32;
            let ha2 = pa[2] as f32 - ga[2] as f32;

            let hb0 = pb[0] as f32 - gb[0] as f32;
            let hb1 = pb[1] as f32 - gb[1] as f32;
            let hb2 = pb[2] as f32 - gb[2] as f32;

            let r0 = (l0 + k * (ha0 + hb0)).clamp(0.0, 255.0).round() as u8;
            let r1 = (l1 + k * (ha1 + hb1)).clamp(0.0, 255.0).round() as u8;
            let r2 = (l2 + k * (ha2 + hb2)).clamp(0.0, 255.0).round() as u8;

            out.put_pixel(x, y, image::Rgb([r0, r1, r2]));
        }
    }

    out
}

#[cfg(all(test, not(target_arch = "wasm32")))]
#[test]
fn drawing_uses_the_selected_target_and_alignment() {
    let mut gui = GuiState::default();
    assert!(gui.drawing_settings().is_none());

    let target = SourceImg::from_fn(256, 128, |x, _| {
        if x < 128 { image::Rgb([255, 0, 0]) } else { image::Rgb([0, 0, 255]) }
    });
    gui.target_selection = Some(("test".to_owned(), target));
    gui.target_crop.x = 1.0;
    gui.target_proximity = 7;

    let settings = gui.drawing_settings().unwrap();
    let (target, _) = settings.get_target().unwrap();
    assert_eq!(settings.proximity_importance, 7);
    assert_eq!(target.dimensions(), (128, 128));
    assert!(target.pixels().all(|p| *p == image::Rgb([0, 0, 255])));
}
