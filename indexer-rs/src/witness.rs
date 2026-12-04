// Bitcoin Script push encodings, including small integers and non-minimal pushes.
use std::borrow::Cow;

fn push<'a>(script: &mut &'a [u8]) -> Option<Cow<'a, [u8]>> {
    let (&op, rest) = script.split_first()?;
    *script = rest;
    let len = match op {
        0..=75 => op as usize,
        76..=78 => {
            let width = 1 << (op - 76);
            let (count, rest) = script.split_at_checked(width)?;
            *script = rest;
            count
                .iter()
                .rev()
                .fold(0usize, |n, &b| (n << 8) | b as usize)
        }
        79 => return Some(Cow::Owned(vec![0x81])),
        81..=96 => return Some(Cow::Owned(vec![op - 80])),
        _ => return None,
    };
    let (data, rest) = script.split_at_checked(len)?;
    *script = rest;
    Some(Cow::Borrowed(data))
}

pub fn payload(script: &[u8]) -> Option<Vec<u8>> {
    if script.first() != Some(&32) || script.get(33) != Some(&0xac) {
        return None;
    }
    let mut frame = script.get(34..)?.strip_suffix(&[0x68])?;
    if !push(&mut frame)?.is_empty() {
        return None;
    }
    frame = frame.strip_prefix(&[0x63])?;
    if push(&mut frame)?.as_ref() != b"TACIT"
        || push(&mut frame)?.as_ref() != [1]
        || frame.is_empty()
    {
        return None;
    }
    let mut payload = Vec::new();
    while !frame.is_empty() {
        payload.extend_from_slice(&push(&mut frame)?);
    }
    Some(payload)
}
