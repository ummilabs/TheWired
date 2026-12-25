/** An empty record for keys that anybody can write, such as the id, the space
 *  or the artist's name in a tag. In a plain `{}`, "constructor" and
 *  "__proto__" are there from the start: code that takes one of them for a list
 *  throws, and writing into it changes every object of the app. This record
 *  knows only what was put in, and so do the copies Immer makes of it. */
export const recordOf = <T>(): Record<string, T> => Object.create(null) as Record<string, T>;
