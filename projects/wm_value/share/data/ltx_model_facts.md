# LTX-2.5 WAM (checkpoint 1107 @ 157500) — model facts and where each came from (2026-11-25)

Served checkpoint: /local/aliangdw/ltx_1107/batch_value_learning/checkpoints/ltx_serve/checkpoints/ltx25_10_datasets_3s_7latents_action_expert_l1_idm_full_depth_1107/42/157500 (Orbax, OCDBT, 25 GB params/).
Config: batch_value_learning/src/openpi/training/config/configs/ltx.py (serve twin `..._1107_yam_serve_gpu`).

| fact | value | source |
|---|---|---|
| base model | LTX-2.5 video model, dataset-balanced continuation 1105 @ 19999 (EMA), frozen | ltx.py `_DATASET_BALANCE_VIDEO_MODEL_PARAMS` = `{LTX25_VIDEO_DATASET_BALANCE_NAME}/42/19999/params`; `JointCheckpointWarmStartWeightLoader(... restore_destination_only=True)`; section header "Action and value experts on a frozen LTX-2.5 video model" |
| video pretraining data | RoboCOIN, AgiBot World, MolmoYAM, ABC, AgiBot Beta (1020 argus video) + WorldEngine, RoboMIND 2.0, FineART, RealSource (1104 "nine datasets"); shares ∝ √ eligible clip starts (1105) | ltx.py module docstring l.3-4; `_nine_datasets` docstring l.1366+; `_dataset_balanced_video_trainer` docstring |
| action expert data | the nine + TRI LBM expert teleop + AgiBot World PhysicalReasoning / RL expert demos ("10_datasets") | `_l1_on_dataset_balanced_video_model` docstring and `tri_lbm_sub`, `expert_sub` |
| parameters (served) | 16.769 B total: blocks 12.902 B (48 × 268.8 M), text_connector 1.613 B, time_embed 0.169 B, prompt_adaln 0.051 B, mot_experts/0 2.033 B (layers 2.016 B, condition_embedder 12.9 M, action_token_embed 4.3 M), proj_in/out 1 M | sum of `write_shape` over the 2760 leaves in `params/_METADATA` (tree_metadata), grouped by key path; no arrays loaded |
| trainable | 2.03 B = `mot_experts/0` (the action expert; one layer per backbone block = 48, hidden 1024, L1 action loss variant "l1_idm") | `_full_depth_experts` docstring ("one layer per backbone block"), `_EXPERT_HIDDEN_DIM = 1024`, `model.mot_config.experts.0.num_layers = _LTX_NUM_BLOCKS (48)`; config name `..._l1_idm_...`; backbone loaded frozen from 1105 |
| frozen | 14.74 B (blocks + text_connector + embeddings + proj) and the Gemma 4 prompt encoder 11.96 B | metadata sums above; `ltx25_text_encoder/text_encoder/config.json` (gemma4_unified, text hidden 3840, 48 layers) summed from 5 safetensors headers |
| checkpoint | 1107, seed 42, step 157500 | path; `_L1_ON_DATASET_BALANCE_SERVE_STEP` |
| actions | 90 × 20 unified bimanual EEF (`UNIFIED_BIMANUAL_EEF_20D_ACTION_SPEC`), action_horizon 90, 30 Hz; adapter executes 45 (stop-and-go) | ltx.py `_ACTION_HORIZON = 90`, `"action_dim": 20`, `_full_depth_experts` action_space_spec; adapter `--predictions-used` (chunk_len 45) |
| observations | 3 cameras tiled 768 × 192 (`_PIXEL_WIDTH/_PIXEL_HEIGHT`), 1.5 s history / 3 s prediction on the 32/3 Hz grid: 3 history + 4 prediction latents of 8 frames (`_LAYOUT`), 17 history frames | ltx.py l.131-137; adapter metadata history_ticks |
| generation | CFG scale 3.0, rescale 0.7 vs LTX-2.5 default negative prompt; 30 Euler steps | `_yam_serve_twin`: `classifier_free_guidance_scale=3.0`, `classifier_free_guidance_rescale=0.7`, `uncond_text_embeddings_path`; steps: Max's handoff / our report (wm_log "Euler · 30 steps default") — not found as a config field, so from the handoff |
| serving | one 80 GB GPU, bf16 weights, VAE decoder, both guidance rows (`_yam_serve_gpu_twin` docstring); dgx01 A100, adapter over ssh tunnel; 6–10 s/plan measured 2026-11-25 | ltx.py l.933-948; our adapter logs |
| prompting | Gemma 4 features post `video_text_proj_in`; decision mode banks by gemini-4-carbon (`--bank-model`), picks by the Gemini Decisions API (gemini-decision-1) per half-plan | ltx.py l.145/547; ltx_adapter.py `--decisions`, `--bank-model`; dgx01 adapter logs |

Uncertain: the 30-step count is from the handoff, not the config; "critic" is only the checkpoint's container key (the 1107 line has no value expert: `mot_experts` has a single expert 0). Gemma encoder count is from safetensors headers (11.96 B).
