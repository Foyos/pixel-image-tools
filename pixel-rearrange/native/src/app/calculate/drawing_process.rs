use crate::app::SeedColor;

use std::error::Error;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, RwLock, mpsc};
use std::time::Duration;

use super::{GenerationSettings, ProgressMsg, SWAPS_PER_GENERATION_PER_PIXEL, heuristic};

#[derive(Clone, Copy, PartialEq, Eq)]
pub struct PixelData {
    pub stroke_id: u32,
    pub last_edited: u32,
}

impl PixelData {
    pub(crate) fn init_canvas(frame_count: u32) -> Vec<PixelData> {
        vec![
            PixelData {
                stroke_id: 0,
                last_edited: frame_count,
            };
            DRAWING_CANVAS_SIZE * DRAWING_CANVAS_SIZE
        ]
    }
}

pub const DRAWING_CANVAS_SIZE: usize = 128;
const STROKE_REWARD: i64 = -10_000_000_000;
// Bound the settling time after the final brush update.
const MAX_PASSES_PER_EDIT: usize = 12;

fn grid_positions(side: usize) -> impl Iterator<Item = (u16, u16)> {
    (0..side * side).map(move |i| ((i % side) as u16, (i / side) as u16))
}

fn grid_neighbors(side: usize) -> Vec<[Option<usize>; 4]> {
    (0..side * side)
        .map(|pos| {
            let x = pos % side;
            let y = pos / side;
            [
                (x > 0).then(|| pos - 1),
                (x + 1 < side).then(|| pos + 1),
                (y > 0).then(|| pos - side),
                (y + 1 < side).then(|| pos + side),
            ]
        })
        .collect()
}

fn stroke_delta(
    a: usize,
    b: usize,
    assignments: &[usize],
    data: &[PixelData],
    neighbors: &[[Option<usize>; 4]],
) -> i64 {
    let stroke_a = data[assignments[a]].stroke_id;
    let stroke_b = data[assignments[b]].stroke_id;
    if stroke_a == stroke_b {
        return 0;
    }

    // The edge between the two destinations has the same cost after swapping.
    let edge_delta = |pos: usize, other: usize, before: u32, after: u32| {
        neighbors[pos]
            .into_iter()
            .flatten()
            .filter(|&neighbor| neighbor != other)
            .map(|neighbor| {
                let stroke = data[assignments[neighbor]].stroke_id;
                i64::from(stroke != 0 && stroke == after)
                    - i64::from(stroke != 0 && stroke == before)
            })
            .sum::<i64>()
    };
    STROKE_REWARD * (edge_delta(a, b, stroke_a, stroke_b) + edge_delta(b, a, stroke_b, stroke_a))
}

pub fn drawing_process_genetic(
    settings: GenerationSettings,
    tx: mpsc::SyncSender<ProgressMsg>,
    colors: Arc<RwLock<Vec<SeedColor>>>,
    pixel_data: Arc<RwLock<Vec<PixelData>>>,
    my_id: u32,
    current_id: Arc<AtomicU32>,
) -> Result<(), Box<dyn Error>> {
    let (target, weights) = settings.get_target()?;
    let side = settings.sidelen as usize;
    let positions: Vec<_> = grid_positions(side).collect();
    let neighbors = grid_neighbors(side);
    let mut assignments: Vec<_> = (0..positions.len()).collect();
    let mut rng = frand::Rand::with_seed(12345);

    let mut snapshot = Vec::new();
    let mut source_colors = Vec::new();
    let mut costs = vec![0; positions.len()];
    let mut passes_left = 0;
    let mut costs_dirty = false;

    while my_id == current_id.load(Ordering::Relaxed) {
        {
            let colors = colors.read().unwrap();
            let data = pixel_data.read().unwrap();
            if *data != snapshot {
                snapshot.clone_from(&data);
                source_colors.clear();
                source_colors.extend(colors.iter().map(|color| {
                    let [r, g, b, _] = color.rgba;
                    ((r * 256.0) as u8, (g * 256.0) as u8, (b * 256.0) as u8)
                }));
                if snapshot.iter().any(|pixel| pixel.stroke_id != 0) {
                    passes_left = MAX_PASSES_PER_EDIT;
                    costs_dirty = true;
                }
            }
        }

        if passes_left == 0 {
            std::thread::sleep(Duration::from_millis(12));
            continue;
        }
        passes_left -= 1;

        let cost = |source: usize, destination: usize| {
            let (x, y) = positions[destination];
            let [r, g, b] = target.get_pixel(x.into(), y.into()).0;
            heuristic(
                positions[source],
                positions[destination],
                source_colors[source],
                (r, g, b),
                weights[destination],
                settings.proximity_importance,
            )
        };

        if costs_dirty {
            for (destination, &source) in assignments.iter().enumerate() {
                costs[destination] = cost(source, destination);
            }
            costs_dirty = false;
        }

        let mut changed = false;
        let radius = (side / 4) as i16;
        for _ in 0..SWAPS_PER_GENERATION_PER_PIXEL * assignments.len() {
            let a = rng.gen_range(0..assignments.len() as u64) as usize;
            let (x, y) = positions[a];
            let bx = (x as i16 + rng.gen_range(-radius..radius + 1)).clamp(0, side as i16 - 1);
            let by = (y as i16 + rng.gen_range(-radius..radius + 1)).clamp(0, side as i16 - 1);
            let b = by as usize * side + bx as usize;
            if a == b {
                continue;
            }

            let cost_a = cost(assignments[b], a);
            let cost_b = cost(assignments[a], b);
            let delta = cost_a + cost_b - costs[a] - costs[b]
                + stroke_delta(a, b, &assignments, &snapshot, &neighbors);
            if delta < 0 {
                assignments.swap(a, b);
                costs[a] = cost_a;
                costs[b] = cost_b;
                changed = true;
            }
        }

        if changed && tx.send(ProgressMsg::UpdateAssignments(assignments.clone())).is_err() {
            break;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stroke_swap_matches_the_change_in_total_edge_cost() {
        let side = 3;
        let neighbors = grid_neighbors(side);
        let data = [1, 2, 0, 1, 1, 2, 0, 2, 2].map(|stroke_id| PixelData {
            stroke_id,
            last_edited: 0,
        });
        let assignments: Vec<_> = (0..side * side).collect();
        let total_cost = |mapping: &[usize]| {
            let mut total = 0;
            for (pos, adjacent) in neighbors.iter().enumerate() {
                let stroke = data[mapping[pos]].stroke_id;
                for neighbor in adjacent.iter().flatten().copied() {
                    if pos < neighbor && stroke != 0 && stroke == data[mapping[neighbor]].stroke_id {
                        total += STROKE_REWARD;
                    }
                }
            }
            total
        };

        for a in 0..assignments.len() {
            for b in a + 1..assignments.len() {
                let mut swapped = assignments.clone();
                swapped.swap(a, b);
                assert_eq!(
                    stroke_delta(a, b, &assignments, &data, &neighbors),
                    total_cost(&swapped) - total_cost(&assignments),
                );
            }
        }
    }

    #[test]
    fn drawing_worker_stops_reassigning_until_the_next_edit() {
        let side = 4;
        let mut target = vec![255; side * side * 3];
        target[3..6].fill(0);
        let mut settings = GenerationSettings::default(uuid::Uuid::nil(), String::new());
        settings.sidelen = side as u32;
        settings.set_raw_target(image::RgbImage::from_raw(side as u32, side as u32, target).unwrap());
        let white = SeedColor { rgba: [1.0; 4] };
        let black = SeedColor { rgba: [0.0, 0.0, 0.0, 1.0] };
        let colors = Arc::new(RwLock::new(vec![white; side * side]));
        let pixels = Arc::new(RwLock::new(vec![PixelData {
            stroke_id: 0,
            last_edited: 0,
        }; side * side]));
        let id = Arc::new(AtomicU32::new(1));
        let (tx, rx) = mpsc::sync_channel(1);
        let worker = {
            let (colors, pixels, id) = (colors.clone(), pixels.clone(), id.clone());
            std::thread::spawn(move || {
                drawing_process_genetic(settings, tx, colors, pixels, 1, id).unwrap()
            })
        };

        let settle = || {
            let mut latest = match rx.recv_timeout(Duration::from_secs(2)).unwrap() {
                ProgressMsg::UpdateAssignments(mapping) => mapping,
                _ => panic!("expected drawing assignments"),
            };
            while let Ok(ProgressMsg::UpdateAssignments(mapping)) =
                rx.recv_timeout(Duration::from_millis(150))
            {
                latest = mapping;
            }
            latest
        };
        {
            let mut colors = colors.write().unwrap();
            let mut pixels = pixels.write().unwrap();
            colors[0] = black;
            pixels[0] = PixelData { stroke_id: 1, last_edited: 1 };
        }
        assert_eq!(settle()[1], 0);
        {
            let mut colors = colors.write().unwrap();
            let mut pixels = pixels.write().unwrap();
            colors[0] = white;
            colors[2] = black;
            pixels[0] = PixelData { stroke_id: 2, last_edited: 2 };
            pixels[2] = PixelData { stroke_id: 3, last_edited: 2 };
        }
        assert_eq!(settle()[1], 2);
        id.store(2, Ordering::Relaxed);
        worker.join().unwrap();
    }
}
