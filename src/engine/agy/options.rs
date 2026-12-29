//! Guide: docs/components/antigravity.md
//! ACP options describe one session. A model change can replace every option.
use super::*;

#[derive(Default, Clone)]
pub(super) struct Options {
    pub models: Vec<Value>,
    pub revision: String,
    pub current: Option<String>,
    pub effort: Option<String>,
    pub mode: Option<String>,
    pub modes: Vec<String>,
    notified_mode: bool,
    modern: bool,
}

fn select<'a>(options: &'a Value, key: &str) -> Option<&'a Value> {
    // Neither a catalog nor an acknowledgement can choose between two
    // definitions of the same option. Count all types before trusting one.
    let mut rows = options.as_array()?.iter().filter(|v| v["id"] == key);
    let row = rows.next()?;
    (rows.next().is_none() && row["type"] == "select").then_some(row)
}

fn choices(config: &Value) -> Vec<&Value> {
    let mut choices = vec![];
    for item in config["options"].as_array().into_iter().flatten() {
        if let Some(group) = item["options"].as_array() {
            choices.extend(group);
        } else {
            choices.push(item);
        }
    }
    choices
}

fn model_value(v: &Value) -> Option<String> {
    v.as_str().filter(|s| model_id(s)).map(String::from)
}

fn value(v: &Value) -> Option<String> {
    v.as_str().filter(|s| identifier(s)).map(String::from)
}

fn values(config: Option<&Value>, allowed: &[&str], limit: usize) -> Vec<String> {
    let mut seen = std::collections::HashSet::new();
    config
        .into_iter()
        .flat_map(choices)
        .filter_map(|v| value(&v["value"]))
        .filter(|s| allowed.is_empty() || allowed.contains(&s.as_str()))
        .filter(|s| seen.insert(s.clone()))
        .take(limit)
        .collect()
}

impl Options {
    pub fn observe_mode(&mut self, id: &Value) {
        self.mode = value(id);
        self.notified_mode = self.mode.is_some();
    }

    // A setup response may leave configuration to preceding updates. An
    // explicit empty catalog, unlike an omitted field, does withdraw choices.
    pub fn merge_session(&mut self, v: &Value) {
        if v.get("configOptions").is_some() {
            *self = self.updated(v);
        } else if v.get("models").is_some() {
            let mut next = self.updated(v);
            next.mode = self.mode.take();
            next.modes = std::mem::take(&mut self.modes);
            next.notified_mode = self.notified_mode;
            *self = next;
        } else if self.revision.is_empty() {
            self.revision = compat::model_revision(&self.models);
        }
    }
    pub fn updated(&self, v: &Value) -> Self {
        let configs = &v["configOptions"];
        let modern = select(configs, "model");
        let (current, entries, key) = if let Some(model) = modern {
            (model_value(&model["currentValue"]), choices(model), "value")
        } else if configs
            .as_array()
            .is_some_and(|rows| rows.iter().any(|row| row["id"] == "model"))
        {
            // An ambiguous model option cannot authorize a legacy fallback.
            (None, vec![], "value")
        } else if !self.modern && v.get("models").is_none() && configs.is_array() {
            // A legacy model catalog is separate from configOptions. A mode
            // update can replace the latter without withdrawing the former.
            (self.current.clone(), self.models.iter().collect(), "id")
        } else {
            let models = &v["models"];
            (
                model_value(&models["currentModelId"]),
                models["availableModels"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .collect(),
                "modelId",
            )
        };
        let levels = select(configs, "thought_level");
        let effort = levels.and_then(|c| value(&c["currentValue"]));
        let levels = values(levels, &[], 32);
        let mut models = vec![];
        for entry in entries {
            let Some(id) = model_value(&entry[key]) else {
                continue;
            };
            if models.len() >= 256 || models.iter().any(|m: &Value| m["id"] == id) {
                continue;
            }
            let mut row = json!({"id":id,"efforts":[]});
            if let Some(name) = entry["name"].as_str().filter(|n| !n.trim().is_empty()) {
                row["name"] = json!(clean(name).chars().take(120).collect::<String>());
            }
            // Legacy set_model cannot confirm a requested effort. Still show
            // an observed thought_level in settings, never offer it for writes.
            if modern.is_some() && current.as_ref() == Some(&id) {
                row["efforts"] = json!(levels);
            }
            models.push(row);
        }
        let mode = select(configs, "mode");
        let modes = values(mode, &["default", "auto", "plan", "accept-edits"], 4);
        // A separate current_mode_update can coexist with model-only
        // configOptions. It grants no choices. An explicit mode row, even an
        // invalid one, supersedes it. Never retain a withdrawn config mode.
        let notified_mode = self.notified_mode
            && configs
                .as_array()
                .is_some_and(|rows| rows.iter().all(|row| row["id"] != "mode"));
        Self {
            revision: compat::model_revision(&models),
            models,
            current,
            effort,
            mode: if notified_mode {
                self.mode.clone()
            } else {
                mode.and_then(|v| value(&v["currentValue"]))
            },
            notified_mode,
            modes,
            modern: modern.is_some(),
        }
    }
    // ACP exposes thought_level for the selected model only. A different
    // modern model can defer checking an existing preference until creation.
    // Never advertise the borrowed value for a live turn or a legacy agent.
    pub fn creation_models(&self, defaults: &Value) -> Vec<Value> {
        let mut rows = self.models.clone();
        if self.modern
            && defaults["harness"] == "antigravity"
            && let Some(current) = self.current.as_deref()
            && let Some(id) = defaults["model"].as_str().filter(|id| *id != current)
            && let Some(level) = defaults["effort"].as_str().filter(|e| identifier(e))
            && let Some(row) = rows.iter_mut().find(|m| m["id"] == id)
        {
            row["efforts"] = json!([level]);
            row["saved_effort"] = json!(true);
        }
        rows
    }
    pub fn catalog(&self) -> Value {
        let models: Vec<_> = self.models.iter().map(|v| &v["id"]).collect();
        json!({"models":models,"current":self.current,"options":self.models,"scope":"session"})
    }
    pub fn settings(&self) -> Value {
        json!({"model":self.current,"effort":self.effort,"permission_mode":self.mode})
    }
}
impl Metadata {
    pub fn can_select_model(&self) -> bool {
        if self.options.modern {
            !self.config_missing
        } else {
            !self.legacy_missing
        }
    }
    async fn change(&mut self, p: &mut Pipe, id: &str, key: &str, wanted: &str) -> Result<()> {
        let legacy = key == "model" && !self.options.modern;
        let (method, params) = if legacy {
            ensure!(!self.legacy_missing, "UNSUPPORTED");
            (
                "session/set_model",
                json!({"sessionId":id,"modelId":wanted}),
            )
        } else {
            ensure!(!self.config_missing, "UNSUPPORTED");
            (
                "session/set_config_option",
                json!({"sessionId":id,"configId":key,"value":wanted}),
            )
        };
        let previous_mode = self.options.mode.clone();
        let response = p
            .rpc_with(method, params, |event| {
                if event["sessionId"] == id {
                    self.update(&event["update"]);
                }
            })
            .await;
        match &response {
            Ok(ack) if legacy => {
                ensure!(ack.is_object() || ack.is_null(), "BAD_ACP");
                // An empty legacy acknowledgement confirms the request unless
                // the agent supplied a newer catalog naming a different model.
                if !self.options.modern {
                    self.options.current = Some(wanted.into());
                }
                self.options.merge_session(ack);
                ensure!(self.options.current.as_deref() == Some(wanted), "BAD_ACP");
            }
            Ok(v) => {
                let observed = select(&v["configOptions"], key).context("BAD_ACP")?;
                ensure!(observed["currentValue"] == wanted, "BAD_ACP");
                self.options = self.options.updated(v);
            }
            Err(err) => match err.to_string().as_str() {
                // Only a matched method-not-found retires this setter. Other
                // settings on the same connection may use another method.
                "UNSUPPORTED" if legacy => self.legacy_missing = true,
                "UNSUPPORTED" => self.config_missing = true,
                "NATIVE_REJECTED" | "AUTH_REQUIRED" => (),
                _ => return response.map(|_| ()),
            },
        }
        // A write grant permits choosing a model, not changing permissions.
        // Check each acknowledgement before another setting or a prompt. Even
        // a refusal can be accompanied by a new configuration notification.
        if key != "mode" && previous_mode.is_some() && previous_mode != self.options.mode {
            self.mode_changed = true;
            bail!("AGY_MODE_CHANGED");
        }
        // A refused switch can still report a different mode. Keep the
        // refusal, but require an acknowledged choice before another prompt.
        if key == "mode" && response.is_err() && previous_mode != self.options.mode {
            self.mode_changed = true;
        }
        response.map(|_| ())
    }
    pub async fn apply(&mut self, p: &mut Pipe, id: &str, model: &str, effort: &str) -> Result<()> {
        ensure!(!self.mode_changed, "AGY_MODE_CHANGED");
        if !model.is_empty() {
            ensure!(self.can_select_model(), "UNSUPPORTED");
            ensure!(
                self.options.models.iter().any(|v| v["id"] == model),
                "BAD_MODEL"
            );
            if !self.options.modern {
                ensure!(effort.is_empty(), "BAD_EFFORT");
            }
            if !self.options.modern || self.options.current.as_deref() != Some(model) {
                self.change(p, id, "model", model).await?;
            }
        }
        if !effort.is_empty() {
            ensure!(
                self.options.models.iter().any(|v| v["id"] == model
                    && v["efforts"]
                        .as_array()
                        .is_some_and(|a| a.iter().any(|e| e == effort))),
                "BAD_EFFORT"
            );
            if self.options.effort.as_deref() != Some(effort) {
                self.change(p, id, "thought_level", effort).await?;
                // The effort acknowledgement replaces all options, including
                // the model confirmed one RPC earlier. Keep the new observation.
                ensure!(
                    self.options.current.as_deref() == Some(model),
                    "NATIVE_REJECTED"
                );
            }
        }
        Ok(())
    }
    pub async fn set_mode(&mut self, p: &mut Pipe, id: &str, mode: &str) -> Result<()> {
        ensure!(
            self.options.modes.iter().any(|s| s == mode),
            "BAD_PERMISSION"
        );
        self.change(p, id, "mode", mode).await?;
        self.mode_changed = false;
        Ok(())
    }
}
