import { createContext, useContext } from 'react';

/** Whether the controls of a page may be used; if not, they show as words. */
const EditableContext = createContext(true);
export const EditableProvider = EditableContext.Provider;
export const useEditable = () => useContext(EditableContext);
