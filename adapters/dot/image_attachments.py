"""Protocol v1.4 local image references; never download or open network paths."""
import os
from pathlib import Path
import re

MIMES = {'.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
         '.webp': 'image/webp', '.gif': 'image/gif'}
MAX_BYTES = 20 * 1024 * 1024


def normalize_attachments(items, verify_files=False, cwd=None):
    if not isinstance(items, list) or len(items) > 6:
        raise ValueError('Expected at most six image attachments')
    output = []
    for item in items:
        if not isinstance(item, dict) or set(item) - {'name', 'path', 'mime'}:
            raise ValueError('Invalid attachment fields')
        name, raw = item.get('name'), item.get('path')
        if not isinstance(name, str) or not 1 <= len(name) <= 255 or any(ord(c) < 32 for c in name):
            raise ValueError('Invalid attachment name')
        if not isinstance(raw, str) or not 1 <= len(raw) <= 4096 or any(ord(c) < 32 for c in raw):
            raise ValueError('Invalid attachment path')
        p = Path(raw)
        # Reject UNC, device namespaces, URLs and Windows alternate data streams.
        if raw.startswith(('\\\\', '//')) or '://' in raw or not p.is_absolute() or ':' in raw[2:]:
            raise ValueError('Expected an absolute local image path')
        mime = MIMES.get(p.suffix.lower())
        if mime is None or item.get('mime', mime) != mime:
            raise ValueError('Invalid image format or MIME')
        if verify_files:
            resolved = p.resolve(strict=True)
            if cwd is not None and not resolved.is_relative_to(Path(cwd).resolve(strict=True)):
                raise ValueError('Image must be inside the request working directory')
            if str(resolved).startswith(('\\\\', '//')) or not resolved.is_file():
                raise ValueError('Expected a local image file')
            with resolved.open('rb') as stream:
                if os.fstat(stream.fileno()).st_size > MAX_BYTES:
                    raise ValueError('Image exceeds 20 MiB')
                head = stream.read(12)
            valid = (mime == 'image/png' and head.startswith(b'\x89PNG\r\n\x1a\n') or
                     mime == 'image/jpeg' and head.startswith(b'\xff\xd8\xff') or
                     mime == 'image/gif' and head[:6] in (b'GIF87a', b'GIF89a') or
                     mime == 'image/webp' and head[:4] == b'RIFF' and head[8:12] == b'WEBP')
            if not valid:
                raise ValueError('Image signature does not match its format')
        output.append({'name': name, 'path': raw, 'mime': mime})
    return output


def merge_result_images(text, attachments=None, cwd=None):
    """Strict explicit attachments; unconvertible Markdown is kept as text."""
    if not cwd or not Path(cwd).is_absolute():
        if attachments:
            raise ValueError('Image result requires an absolute working directory')
        return text, []
    result = normalize_attachments(attachments if attachments is not None else [], verify_files=True, cwd=cwd)
    seen = {os.path.normcase(str(Path(a['path']).resolve())) for a in result}
    def replace(match):
        raw = match.group(2).strip()
        if raw.startswith('<') and raw.endswith('>'):
            raw = raw[1:-1]
        if raw.startswith(('\\\\', '//')) or re.match(r'^[A-Za-z][A-Za-z0-9+.-]*:', raw) and not re.match(r'^[A-Za-z]:[\\/]', raw):
            return match.group(0)
        path = Path(raw)
        if not path.is_absolute():
            if not cwd or not Path(cwd).is_absolute():
                return match.group(0)
            path = Path(cwd) / path
        try:
            normalized = normalize_attachments([{'name': path.name, 'path': str(path.absolute())}], verify_files=True, cwd=cwd)[0]
            key = os.path.normcase(str(path.resolve()))
        except (ValueError, OSError):
            return match.group(0)
        if key not in seen:
            if len(result) >= 6:
                return match.group(0)
            result.append(normalized); seen.add(key)
        return ''
    cleaned = re.sub(r'!\[([^\]]*)\]\((<[^>]+>|[^\n)]+)\)', replace, text)
    if result:
        cleaned = re.sub(r'\n{3,}', '\n\n', cleaned).strip()
    return cleaned, result
