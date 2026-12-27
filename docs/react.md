# React hooks

Both hooks of `image-recode/react` in full. The short version is in the [README](https://github.com/vitalbadjo/image-recode/blob/main/README.md#react).

`image-recode/react` has a hook for one image at a time and a hook for several files. React is an optional peer dependency: the main entry does not need it.

```jsx
import { useConvertImage } from 'image-recode/react';

function Upload() {
  const { convert, cancel, status, result, error } = useConvertImage();
  return (
    <>
      <input
        type="file"
        accept="image/*"
        onChange={(event) => convert(event.target.files[0], { to: 'webp', resize: { width: 1600 } })}
      />
      {status === 'converting' && <button onClick={cancel}>Cancel</button>}
      {status === 'done' && (
        <p>
          {result.file.name}: {result.file.size} bytes
        </p>
      )}
      {status === 'error' && <p>Could not convert: {error.code}</p>}
    </>
  );
}
```

| Returned | |
| --- | --- |
| `convert(file, options)` | Starts a conversion with the options of `convertImage`. A conversion that is still running is cancelled first. Resolves with the result, or with `undefined` if it failed, was cancelled or was replaced; it never rejects |
| `cancel()` | Stops the running conversion; `status` goes back to `'idle'` |
| `status` | `'idle'`, `'converting'`, `'done'` or `'error'` |
| `result` | What `convertImage` returns, when `status` is `'done'` |
| `error` | An `ImageRecodeError`, when `status` is `'error'` |

- **Nothing runs until you call `convert`.** Options written inline in the component, such as `resize: { width: 1600 }`, are a new object on every render; that never starts a conversion, because the hook does not watch them.
- `convert` and `cancel` are the same functions on every render, so they are safe in dependency lists.
- Leaving the component (unmount) cancels the running conversion.
- A `signal` of your own in the options still works and counts as a cancel, not as an error.
- In Next's App Router use it in a client component (`'use client'`).
- To show the result, make the address once per result and release it: `useEffect(() => { const url = URL.createObjectURL(result.file); setUrl(url); return () => URL.revokeObjectURL(url); }, [result])`. `URL.createObjectURL` written straight into the JSX makes a new address on every render and never frees it.

## Several files

`useConvertImages` runs `convertImages` and keeps the progress: one file at a time, in the order given.

```jsx
import { useConvertImages } from 'image-recode/react';

function UploadMany() {
  const { convert, cancel, status, items, done, total } = useConvertImages();
  return (
    <>
      <input
        type="file"
        accept="image/*"
        multiple
        onChange={(event) => convert(event.target.files, { to: 'webp', resize: { width: 1600 } })}
      />
      {status === 'converting' && (
        <p>
          {done} of {total} <button onClick={cancel}>Cancel</button>
        </p>
      )}
      <ul>
        {items.map((item, index) => (
          <li key={index}>
            {item.source.name}: {item.file ? `${item.file.size} bytes` : `failed (${item.error.code})`}
          </li>
        ))}
      </ul>
    </>
  );
}
```

| Returned | |
| --- | --- |
| `convert(files, options)` | Starts a batch: an array or a `FileList`, and the options of `convertImages`. A batch that is still running is cancelled first, and the list starts empty again. Resolves with the items when every file was tried, or with `undefined` if the batch could not run, was cancelled or was replaced; it never rejects |
| `cancel()` | Stops the running batch. The files already converted stay in `items`; `status` goes back to `'idle'` |
| `status` | `'idle'`, `'converting'`, `'done'` or `'error'` |
| `items` | One entry per file tried so far, in the order given: `{ source, file, error, warnings, … }`, the same as `convertImages` yields. It is a new array each time a file is finished |
| `done`, `total` | How many files were tried so far, and how many the batch has |
| `error` | Only when the batch itself could not run (`status` is `'error'`): wrong options or a wrong list |

- **A file that fails does not stop the others.** Its item has `error` and no `file`, and the batch still ends as `'done'`; look at the items to see whether all of them worked.
- `'done'` after a cancel never happens: a cancelled batch is `'idle'` with `done` below `total`. The file that was being converted at that moment is dropped.
- Nothing runs until `convert` is called, `convert` and `cancel` are the same functions on every render, unmount cancels the batch, and your own `signal` counts as a cancel: the same as in `useConvertImage`.
