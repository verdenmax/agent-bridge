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
    modern: bool,
}

fn select<'a>(options: &'a Value, key: &str) -> Option<&'a Value> {
    options
        .as_array()?
        .iter()
        .find(|v| v["id"] == key && v["type"] == "select")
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

fn value(v: &Value) -> Option<String> {
    v.as_str().filter(|s| identifier(s)).map(String::from)
}

impl Options {
    pub fn read(v: &Value) -> Self {
        Self::default().updated(v)
    }
    pub fn updated(&self, v: &Value) -> Self {
        let configs = &v["configOptions"];
        let modern = select(configs, "model");
        let (current, entries, key) = if let Some(model) = modern {
            (value(&model["currentValue"]), choices(model), "value")
        } else if !self.modern
            && v.get("models").is_none()
            && configs
                .as_array()
                .is_some_and(|rows| rows.iter().all(|row| row["id"] != "model"))
        {
            // A legacy model catalog is separate from configOptions. A mode
            // update can replace the latter without withdrawing the former.
            (self.current.clone(), self.models.iter().collect(), "id")
        } else {
            let models = &v["models"];
            (
                value(&models["currentModelId"]),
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
        let levels: Vec<_> = levels
            .into_iter()
            .flat_map(choices)
            .filter_map(|v| value(&v["value"]))
            .take(32)
            .collect();
        let mut models = vec![];
        for entry in entries {
            let Some(id) = value(&entry[key]) else {
                continue;
            };
            if models.len() >= 256 || models.iter().any(|m: &Value| m["id"] == id) {
                continue;
            }
            let mut row = json!({"id":id,"efforts":[]});
            if let Some(name) = entry["name"].as_str().filter(|n| !n.trim().is_empty()) {
                row["name"] = json!(clean(name).chars().take(120).collect::<String>());
            }
            if current.as_ref() == Some(&id) {
                row["efforts"] = json!(levels);
            }
            models.push(row);
        }
        let mode = select(configs, "mode");
        let modes = mode
            .into_iter()
            .flat_map(choices)
            .filter_map(|v| value(&v["value"]))
            .filter(|s| matches!(s.as_str(), "default" | "auto" | "plan" | "accept-edits"))
            .take(4)
            .collect();
        Self {
            revision: compat::model_revision(&models),
            models,
            current,
            effort,
            mode: mode.and_then(|v| value(&v["currentValue"])),
            modes,
            modern: modern.is_some(),
        }
    }
    pub fn catalog(&self) -> Value {
        let models: Vec<_> = self.models.iter().map(|v| &v["id"]).collect();
        json!({"models":models,"current":self.current,"options":self.models,"scope":"session"})
    }
    pub fn settings(&self) -> Value {
        json!({"model":self.current,"effort":self.effort,"permission_mode":self.mode})
    }
    async fn change(&mut self, p: &mut Pipe, id: &str, key: &str, wanted: &str) -> Result<()> {
        let v = p
            .rpc(
                "session/set_config_option",
                json!({"sessionId":id,"configId":key,"value":wanted}),
            )
            .await?;
        let observed = select(&v["configOptions"], key).context("BAD_ACP")?;
        ensure!(observed["currentValue"] == wanted, "BAD_ACP");
        *self = self.updated(&v);
        Ok(())
    }
    pub async fn apply(&mut self, p: &mut Pipe, id: &str, model: &str, effort: &str) -> Result<()> {
        if !model.is_empty() {
            ensure!(self.models.iter().any(|v| v["id"] == model), "BAD_MODEL");
            if !self.modern {
                ensure!(effort.is_empty(), "BAD_EFFORT");
                p.rpc("session/set_model", json!({"sessionId":id,"modelId":model}))
                    .await?;
                self.current = Some(model.into());
            } else if self.current.as_deref() != Some(model) {
                self.change(p, id, "model", model).await?;
            }
        }
        if !effort.is_empty() {
            ensure!(
                self.models.iter().any(|v| v["id"] == model
                    && v["efforts"]
                        .as_array()
                        .is_some_and(|a| a.iter().any(|e| e == effort))),
                "BAD_EFFORT"
            );
            if self.effort.as_deref() != Some(effort) {
                self.change(p, id, "thought_level", effort).await?;
                // The effort acknowledgement replaces all options, including
                // the model confirmed one RPC earlier. Keep the new observation.
                ensure!(self.current.as_deref() == Some(model), "NATIVE_REJECTED");
            }
        }
        Ok(())
    }
    pub async fn set_mode(&mut self, p: &mut Pipe, id: &str, mode: &str) -> Result<()> {
        ensure!(self.modes.iter().any(|s| s == mode), "BAD_PERMISSION");
        self.change(p, id, "mode", mode).await
    }
}
