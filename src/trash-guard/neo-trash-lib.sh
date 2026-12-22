# neo trash guard library (issue #178). POSIX sh.
# Sourced by rm/find/cp/ssh wrappers. Never falls back to unlink on move failure.

neo_home() {
  if [ -n "${HOME-}" ]; then
    printf '%s\n' "$HOME"
  else
    printf '%s\n' /
  fi
}

neo_guard_bin() {
  if [ -n "${NEO_TRASH_GUARD_BIN-}" ]; then
    printf '%s\n' "$NEO_TRASH_GUARD_BIN"
    return 0
  fi
  # wrappers live in <root>/bin
  printf '%s\n' "$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
}

neo_real_cmd() {
  _name=$1
  _guard=$(neo_guard_bin)
  _oldifs=$IFS
  IFS=:
  for _dir in $PATH; do
    [ -n "$_dir" ] || _dir=.
    [ "$_dir" = "$_guard" ] && continue
    if [ -x "$_dir/$_name" ] && [ ! -d "$_dir/$_name" ]; then
      IFS=$_oldifs
      printf '%s\n' "$_dir/$_name"
      return 0
    fi
  done
  IFS=$_oldifs
  return 1
}

neo_abs_path() {
  _p=$1
  case $_p in
    /*) printf '%s\n' "$_p" ;;
    *) printf '%s\n' "$(pwd)/$_p" ;;
  esac
}

neo_encode_path() {
  # Keep the original path recoverable from the directory name.
  printf '%s' "$1" | sed 's|%|%25|g; s|/|%2F|g'
}

neo_neo_trash_root() {
  printf '%s\n' "$(neo_home)/temp/neo-trash"
}

neo_has_system_trash() {
  if command -v gio >/dev/null 2>&1; then
    return 0
  fi
  if command -v trash-put >/dev/null 2>&1; then
    return 0
  fi
  if [ -d "$(neo_home)/.Trash" ]; then
    return 0
  fi
  if [ -d "$(neo_home)/.local/share/Trash/files" ]; then
    return 0
  fi
  return 1
}

neo_write_origin() {
  _dir=$1
  _abs=$2
  printf '%s\n' "$_abs" > "$_dir/.neo-origin" || return 1
  return 0
}

neo_backup_copy_to_neo_trash() {
  _src=$1
  _abs=$(neo_abs_path "$_src")
  _stamp=$(date -u +%Y%m%dT%H%M%SZ)
  _enc=$(neo_encode_path "$_abs")
  _root=$(neo_neo_trash_root)
  mkdir -p "$_root" || {
    echo "neo-trash: 无法创建 $_root，未改动 $_abs" >&2
    return 1
  }
  _dest_dir="$_root/${_stamp}--${_enc}"
  _n=0
  while [ -e "$_dest_dir" ]; do
    _n=$((_n + 1))
    _dest_dir="$_root/${_stamp}--${_enc}--${_n}"
  done
  mkdir -p "$_dest_dir" || {
    echo "neo-trash: 无法创建 $_dest_dir，未改动 $_abs" >&2
    return 1
  }
  _base=$(basename -- "$_abs")
  if [ -d "$_src" ] && [ ! -L "$_src" ]; then
    cp -a -- "$_src" "$_dest_dir/$_base" || {
      echo "neo-trash: 留底失败 $_abs" >&2
      return 1
    }
  else
    cp -p -- "$_src" "$_dest_dir/$_base" || cp -- "$_src" "$_dest_dir/$_base" || {
      echo "neo-trash: 留底失败 $_abs" >&2
      return 1
    }
  fi
  neo_write_origin "$_dest_dir" "$_abs" || {
    echo "neo-trash: 无法记下原路径 $_abs" >&2
    return 1
  }
  return 0
}

neo_try_system_trash() {
  _src=$1
  if command -v gio >/dev/null 2>&1; then
    if gio trash -- "$_src" >/dev/null 2>&1 && [ ! -e "$_src" ]; then
      return 0
    fi
  fi
  if command -v trash-put >/dev/null 2>&1; then
    if trash-put -- "$_src" >/dev/null 2>&1 && [ ! -e "$_src" ]; then
      return 0
    fi
  fi
  if [ -d "$(neo_home)/.Trash" ]; then
    _abs=$(neo_abs_path "$_src")
    _base=$(basename -- "$_abs")
    _dest="$(neo_home)/.Trash/${_base}"
    _n=0
    while [ -e "$_dest" ]; do
      _n=$((_n + 1))
      _dest="$(neo_home)/.Trash/${_base}.${_n}"
    done
    if mv -- "$_src" "$_dest"; then
      printf '%s\n' "$_abs" > "${_dest}.neo-origin" 2>/dev/null || true
      return 0
    fi
  fi
  return 1
}

neo_move_to_neo_trash() {
  _src=$1
  _abs=$(neo_abs_path "$_src")
  _stamp=$(date -u +%Y%m%dT%H%M%SZ)
  _enc=$(neo_encode_path "$_abs")
  _root=$(neo_neo_trash_root)
  mkdir -p "$_root" || {
    echo "neo-trash: 无法创建 $_root，未删除 $_abs" >&2
    return 1
  }
  _dest_dir="$_root/${_stamp}--${_enc}"
  _n=0
  while [ -e "$_dest_dir" ]; do
    _n=$((_n + 1))
    _dest_dir="$_root/${_stamp}--${_enc}--${_n}"
  done
  mkdir -p "$_dest_dir" || {
    echo "neo-trash: 无法创建 $_dest_dir，未删除 $_abs" >&2
    return 1
  }
  _base=$(basename -- "$_abs")
  if ! mv -- "$_src" "$_dest_dir/$_base"; then
    echo "neo-trash: 移动失败，未删除 $_abs" >&2
    return 1
  fi
  if ! neo_write_origin "$_dest_dir" "$_abs"; then
    echo "neo-trash: 已移动但无法记下原路径 $_abs" >&2
    return 1
  fi
  return 0
}

neo_trash_one() {
  _src=$1
  if [ ! -e "$_src" ] && [ ! -L "$_src" ]; then
    echo "neo-trash: 不存在 $_src" >&2
    return 1
  fi
  if neo_has_system_trash; then
    if neo_try_system_trash "$_src"; then
      return 0
    fi
  fi
  neo_move_to_neo_trash "$_src"
}

neo_under_temp() {
  _abs=$(neo_abs_path "$1")
  _temp="$(neo_home)/temp"
  case $_abs in
    "$_temp"|"$_temp"/*) return 0 ;;
  esac
  return 1
}

neo_user_named_temp_cleanup() {
  _target=$1
  _text=${NEO_TRASH_USER_TEXT-}
  [ -n "$_text" ] || return 1
  neo_under_temp "$_target" || return 1
  _home=$(neo_home)
  case $_text in
    *"~/temp"*|*"\$HOME/temp"*|*"${_home}/temp"*|*"~/temp/"*|*"temp/"*) ;;
    *) return 1 ;;
  esac
  case $_text in
    *清理*|*删除*|*清掉*|*删掉*|*清除*|*清空*|*remove*|*delete*|*Delete*|*clean*|*Clean*|*rm\ *|*rm\	*) ;;
    *) return 1 ;;
  esac
  _abs=$(neo_abs_path "$_target")
  _base=$(basename -- "$_abs")
  case $_text in
    *"$_abs"*|*"$_target"*|*"$_base"*|*"~/temp/$_base"*|*"temp/$_base"*) return 0 ;;
  esac
  return 1
}

neo_b64_decode() {
  if printf '' | base64 -d >/dev/null 2>&1; then
    base64 -d
  else
    base64 -D
  fi
}

neo_real_rm() {
  neo_real_cmd rm || printf '%s\n' /bin/rm
}
