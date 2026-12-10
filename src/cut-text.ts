// The longest run of whole characters from the start of `text` that is at
// most `max` code points long. It never splits an emoji or an accented
// letter; when the first one alone is over `max`, the result is "".
export const cutText = (text: string, max: number): string => {
  let kept = "";
  let count = 0;
  for (const { segment } of new Intl.Segmenter(undefined, {
    granularity: "grapheme",
  }).segment(text)) {
    count += Array.from(segment).length;
    if (count > max) break;
    kept += segment;
  }
  return kept;
};
