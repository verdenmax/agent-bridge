//! Guide: docs/components/tasks.md
//! MCP and ACP form-mode elicitation shared by the managed engines. Only explicit,
//! non-secret fields from the original request can be returned to its owner.
use super::*;

fn source(v: &Value) -> (&Value, &Value, &Value) {
    if v["type"] == "control_request" {
        let p = &v["request"];
        (p, &p["requested_schema"], &p["mcp_server_name"])
    } else {
        let p = &v["params"];
        (p, &p["requestedSchema"], &p["serverName"])
    }
}
pub(super) fn is_form(v: &Value) -> bool {
    v["method"] == "mcpServer/elicitation/request"
        || v["method"] == "elicitation/create"
        || (v["type"] == "control_request" && v["request"]["subtype"] == "elicitation")
}
fn sensitive(text: &str) -> bool {
    let s = text.to_lowercase().replace([' ', '_', '-'], "");
    [
        "password",
        "passcode",
        "passwd",
        "secret",
        "token",
        "apikey",
        "credential",
        "privatekey",
        "otpcode",
        "验证码",
        "密码",
        "密钥",
        "口令",
    ]
    .iter()
    .any(|word| s.contains(word))
}
fn choices(spec: &Value) -> Option<Vec<Value>> {
    let mut options = vec![];
    if spec["type"] == "boolean" {
        return Some(vec![
            json!({"label":"是","value":"true"}),
            json!({"label":"否","value":"false"}),
        ]);
    }
    for name in ["oneOf", "anyOf", "enum"] {
        if let Some(items) = spec.get(name) {
            for (n, entry) in items.as_array()?.iter().enumerate() {
                let value = entry.as_str().or_else(|| entry["const"].as_str())?;
                let label = entry["title"]
                    .as_str()
                    .or_else(|| spec["enumNames"][n].as_str())
                    .unwrap_or(value);
                if options.len() >= 64 || value.is_empty() || label.is_empty() {
                    return None;
                }
                options.push(json!({"label":label,"value":value}));
            }
            if options.is_empty() {
                return None;
            }
            break;
        }
    }
    Some(options)
}
pub(super) fn prompt(v: &Value) -> Option<Value> {
    let (p, schema, server) = source(v);
    let reason = p["message"].as_str()?;
    if p["mode"].as_str().is_some_and(|s| s != "form")
        || p.get("url").is_some_and(|u| !u.is_null())
        || schema["type"] != "object"
        || sensitive(reason)
    {
        return None;
    }
    let props = schema["properties"].as_object()?;
    if props.len() > 32 {
        return None;
    }
    let required = schema["required"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default();
    if required
        .iter()
        .any(|k| !k.as_str().is_some_and(|s| props.contains_key(s)))
    {
        return None;
    }
    let mut qs = vec![];
    for (name, spec) in props {
        let ty = spec["type"].as_str()?;
        let label = spec["title"].as_str().unwrap_or(name);
        if !matches!(ty, "string" | "boolean" | "integer" | "number" | "array")
            || sensitive(name)
            || sensitive(label)
            || sensitive(spec["description"].as_str().unwrap_or_default())
            || spec["writeOnly"] == true
            || spec["isSecret"] == true
            || spec["format"] == "password"
        {
            return None;
        }
        let many = ty == "array";
        let options = choices(if many { &spec["items"] } else { spec })?;
        if many && (spec["items"]["type"] != "string" || options.is_empty()) {
            return None;
        }
        let mut question = json!({"id":name,"question":label,"answerType":ty,"description":spec["description"].as_str(),
            "optional":!required.iter().any(|k|k==name),"options":options,"multiSelect":many,"array":many});
        // Mirror only constraints enforced by field(). Never forward an arbitrary schema.
        for key in match ty {
            "array" => &["minItems", "maxItems"][..],
            "string" => &["minLength", "maxLength"][..],
            "integer" | "number" => &["minimum", "maximum"][..],
            _ => &[],
        } {
            let n = &spec[*key];
            if n.is_u64() || matches!(ty, "integer" | "number") && n.is_number() {
                question[*key] = n.clone();
            }
        }
        qs.push(question);
    }
    let title = if v["method"] == "elicitation/create" {
        "Antigravity".to_owned()
    } else {
        server.as_str()?.to_owned()
    };
    Some(
        json!({"title":format!("{title} · 请求填写信息"),"reason":reason,
       "kind":if qs.is_empty(){"approval"}else{"question"},"questions":qs}),
    )
}
fn field(spec: &Value, raw: &str) -> Option<Value> {
    let ty = spec["type"].as_str()?;
    let v = match ty {
        "string" => json!(raw),
        "boolean" | "integer" | "number" | "array" => serde_json::from_str(raw).ok()?,
        _ => return None,
    };
    let size = match ty {
        "integer" | "number" => {
            let x = v.as_f64()?;
            if ty == "integer" && !v.is_i64() && !v.is_u64() {
                return None;
            }
            if spec["minimum"].as_f64().is_some_and(|m| x < m)
                || spec["maximum"].as_f64().is_some_and(|m| x > m)
            {
                return None;
            }
            return Some(v);
        }
        "array" => {
            let values = v.as_array()?;
            let options = choices(&spec["items"])?;
            if values.iter().enumerate().any(|(n, x)| {
                values[..n].contains(x) || !options.iter().any(|opt| opt["value"] == *x)
            }) {
                return None;
            }
            ("minItems", "maxItems", values.len())
        }
        "boolean" => return v.is_boolean().then_some(v),
        _ => {
            let opts = choices(spec)?;
            if !opts.is_empty() && !opts.iter().any(|opt| opt["value"] == v) {
                return None;
            }
            ("minLength", "maxLength", raw.chars().count())
        }
    };
    if spec[size.0].as_u64().is_some_and(|n| (size.2 as u64) < n)
        || spec[size.1].as_u64().is_some_and(|n| size.2 as u64 > n)
    {
        return None;
    }
    Some(v)
}
pub(super) fn result(v: &Value, decline: bool, answers: &[String]) -> Result<Value> {
    if decline {
        ensure!(answers.is_empty(), "BAD_DECISION");
        return Ok(json!({"action":"decline"}));
    }
    let fields = prompt(v).context("UNSUPPORTED")?;
    let qs = fields["questions"].as_array().context("BAD_DECISION")?;
    ensure!(answers.len() == qs.len(), "BAD_DECISION");
    let schema = source(v).1;
    let mut content = json!({});
    for (q, raw) in qs.iter().zip(answers) {
        let key = q["id"].as_str().context("BAD_DECISION")?;
        if raw.trim().is_empty() {
            ensure!(q["optional"] == true, "BAD_DECISION");
            continue;
        }
        content[key] = field(&schema["properties"][key], raw).context("BAD_DECISION")?;
    }
    Ok(json!({"action":"accept","content":content}))
}
