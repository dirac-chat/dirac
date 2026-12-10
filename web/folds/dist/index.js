import { forwardRef, createContext, useContext, useRef, useCallback, useEffect, useLayoutEffect, useState } from "react";
import { jsx, jsxs, Fragment } from "react/jsx-runtime";
import classNames from "classnames";
import { createPortal } from "react-dom";
const color_css_ts_vanilla = "";
var color = { Background: { Container: "var(--oq6d070)", ContainerHover: "var(--oq6d071)", ContainerActive: "var(--oq6d072)", ContainerLine: "var(--oq6d073)", OnContainer: "var(--oq6d074)" }, Surface: { Container: "var(--oq6d075)", ContainerHover: "var(--oq6d076)", ContainerActive: "var(--oq6d077)", ContainerLine: "var(--oq6d078)", OnContainer: "var(--oq6d079)" }, SurfaceVariant: { Container: "var(--oq6d07a)", ContainerHover: "var(--oq6d07b)", ContainerActive: "var(--oq6d07c)", ContainerLine: "var(--oq6d07d)", OnContainer: "var(--oq6d07e)" }, Primary: { Main: "var(--oq6d07f)", MainHover: "var(--oq6d07g)", MainActive: "var(--oq6d07h)", MainLine: "var(--oq6d07i)", OnMain: "var(--oq6d07j)", Container: "var(--oq6d07k)", ContainerHover: "var(--oq6d07l)", ContainerActive: "var(--oq6d07m)", ContainerLine: "var(--oq6d07n)", OnContainer: "var(--oq6d07o)" }, Secondary: { Main: "var(--oq6d07p)", MainHover: "var(--oq6d07q)", MainActive: "var(--oq6d07r)", MainLine: "var(--oq6d07s)", OnMain: "var(--oq6d07t)", Container: "var(--oq6d07u)", ContainerHover: "var(--oq6d07v)", ContainerActive: "var(--oq6d07w)", ContainerLine: "var(--oq6d07x)", OnContainer: "var(--oq6d07y)" }, Success: { Main: "var(--oq6d07z)", MainHover: "var(--oq6d0710)", MainActive: "var(--oq6d0711)", MainLine: "var(--oq6d0712)", OnMain: "var(--oq6d0713)", Container: "var(--oq6d0714)", ContainerHover: "var(--oq6d0715)", ContainerActive: "var(--oq6d0716)", ContainerLine: "var(--oq6d0717)", OnContainer: "var(--oq6d0718)" }, Warning: { Main: "var(--oq6d0719)", MainHover: "var(--oq6d071a)", MainActive: "var(--oq6d071b)", MainLine: "var(--oq6d071c)", OnMain: "var(--oq6d071d)", Container: "var(--oq6d071e)", ContainerHover: "var(--oq6d071f)", ContainerActive: "var(--oq6d071g)", ContainerLine: "var(--oq6d071h)", OnContainer: "var(--oq6d071i)" }, Critical: { Main: "var(--oq6d071j)", MainHover: "var(--oq6d071k)", MainActive: "var(--oq6d071l)", MainLine: "var(--oq6d071m)", OnMain: "var(--oq6d071n)", Container: "var(--oq6d071o)", ContainerHover: "var(--oq6d071p)", ContainerActive: "var(--oq6d071q)", ContainerLine: "var(--oq6d071r)", OnContainer: "var(--oq6d071s)" }, Other: { FocusRing: "var(--oq6d071t)", Shadow: "var(--oq6d071u)", Overlay: "var(--oq6d071v)" } };
var criticalFill = { Main: "var(--dirac-critical-fill)", MainHover: "var(--dirac-critical-fill-hover)", MainActive: "var(--dirac-critical-fill-active)" };
var darkTheme = "dark-theme";
var lightTheme = "light-theme";
const config_css_ts_vanilla = "";
var config = { font: { Inter: "var(--_164xfge1)" }, fontSize: { D400: "var(--_164xfge2)", H1: "var(--_164xfge3)", H2: "var(--_164xfge4)", H3: "var(--_164xfge5)", H4: "var(--_164xfge6)", H5: "var(--_164xfge7)", H6: "var(--_164xfge8)", T500: "var(--_164xfge9)", T400: "var(--_164xfgea)", T300: "var(--_164xfgeb)", T200: "var(--_164xfgec)", B500: "var(--_164xfged)", B400: "var(--_164xfgee)", B300: "var(--_164xfgef)", L400: "var(--_164xfgeg)", O400: "var(--_164xfgeh)", C400: "var(--_164xfgei)" }, lineHeight: { D400: "var(--_164xfgej)", H1: "var(--_164xfgek)", H2: "var(--_164xfgel)", H3: "var(--_164xfgem)", H4: "var(--_164xfgen)", H5: "var(--_164xfgeo)", H6: "var(--_164xfgep)", T500: "var(--_164xfgeq)", T400: "var(--_164xfger)", T300: "var(--_164xfges)", T200: "var(--_164xfget)", B500: "var(--_164xfgeu)", B400: "var(--_164xfgev)", B300: "var(--_164xfgew)", L400: "var(--_164xfgex)", O400: "var(--_164xfgey)", C400: "var(--_164xfgez)" }, letterSpacing: { D400: "var(--_164xfge10)", H1: "var(--_164xfge11)", H2: "var(--_164xfge12)", H3: "var(--_164xfge13)", H4: "var(--_164xfge14)", H5: "var(--_164xfge15)", H6: "var(--_164xfge16)", T500: "var(--_164xfge17)", T400: "var(--_164xfge18)", T300: "var(--_164xfge19)", T200: "var(--_164xfge1a)", B500: "var(--_164xfge1b)", B400: "var(--_164xfge1c)", B300: "var(--_164xfge1d)", L400: "var(--_164xfge1e)", O400: "var(--_164xfge1f)", C400: "var(--_164xfge1g)" }, fontWeight: { W100: "var(--_164xfge1h)", W200: "var(--_164xfge1i)", W300: "var(--_164xfge1j)", W400: "var(--_164xfge1k)", W500: "var(--_164xfge1l)", W600: "var(--_164xfge1m)", W700: "var(--_164xfge1n)", W800: "var(--_164xfge1o)", W900: "var(--_164xfge1p)" }, space: { S0: "var(--_164xfge1q)", S100: "var(--_164xfge1r)", S200: "var(--_164xfge1s)", S300: "var(--_164xfge1t)", S400: "var(--_164xfge1u)", S500: "var(--_164xfge1v)", S600: "var(--_164xfge1w)", S700: "var(--_164xfge1x)" }, radii: { R0: "var(--_164xfge1y)", R300: "var(--_164xfge1z)", R400: "var(--_164xfge20)", R500: "var(--_164xfge21)", Round: "var(--_164xfge22)", Pill: "var(--_164xfge23)" }, borderWidth: { B0: "var(--_164xfge24)", B300: "var(--_164xfge25)", B400: "var(--_164xfge26)", B500: "var(--_164xfge27)", B600: "var(--_164xfge28)", B700: "var(--_164xfge29)" }, zIndex: { Z100: "var(--_164xfge2a)", Z200: "var(--_164xfge2b)", Z300: "var(--_164xfge2c)", Z400: "var(--_164xfge2d)", Max: "var(--_164xfge2e)" }, shadow: { E100: "var(--_164xfge2f)", E200: "var(--_164xfge2g)", E300: "var(--_164xfge2h)", E400: "var(--_164xfge2i)" }, size: { XInherit: "var(--_164xfge2j)", X50: "var(--_164xfge2k)", X100: "var(--_164xfge2l)", X200: "var(--_164xfge2m)", X300: "var(--_164xfge2n)", X400: "var(--_164xfge2o)", X500: "var(--_164xfge2p)", X600: "var(--_164xfge2q)", DialogWidth: "var(--_164xfge2r)", ModalHeight300: "var(--_164xfge2s)", ModalHeight400: "var(--_164xfge2t)", ModalHeight500: "var(--_164xfge2u)", ModalWidth300: "var(--_164xfge2v)", ModalWidth400: "var(--_164xfge2w)", ModalWidth500: "var(--_164xfge2x)", ModalDrawerWidth: "var(--_164xfge2y)" }, transition: {}, opacity: { P500: "var(--_164xfge2z)", P400: "var(--_164xfge30)", P300: "var(--_164xfge31)", Placeholder: "var(--_164xfge32)", Disabled: "var(--_164xfge33)" } };
var configClass = "_164xfge0";
const vars_css_ts_vanilla = "";
var vars = { outline: { FocusRing: "var(--dw378b1)" } };
var varsClass = "dw378b0";
const pxToRem = (px) => parseFloat((px / 16).toFixed(4));
const toRem = (px) => `${pxToRem(px)}rem`;
const canAlignXStart = (anchor, target, offset) => anchor.x + offset + target.width <= document.documentElement.clientWidth;
const canAlignXCenter = (anchor, target, offset) => {
  const xCenter = anchor.x + anchor.width / 2;
  const left = xCenter - target.width / 2;
  if (left < 0)
    return false;
  return left + offset + target.width <= document.documentElement.clientWidth;
};
const canAlignXEnd = (anchor, target, offset) => {
  const xEnd = anchor.x + anchor.width;
  return xEnd - (target.width + offset) >= 0;
};
const canAlignYStart = (anchor, target, offset) => anchor.y + offset + target.height <= document.documentElement.clientHeight;
const canAlignYCenter = (anchor, target, offset) => {
  const yCenter = anchor.y + anchor.height / 2;
  const top = yCenter - target.height / 2;
  if (top < 0)
    return false;
  return top + offset + target.height <= document.documentElement.clientHeight;
};
const canAlignYEnd = (anchor, target, offset) => {
  const yEnd = anchor.y + anchor.height;
  return yEnd - (target.height + offset) >= 0;
};
const alignXStart = (anchor, offset) => ({
  left: `${anchor.x + offset}px`
});
const alignXCenter = (anchor, target, offset) => {
  const xCenter = anchor.x + anchor.width / 2;
  const left = xCenter - target.width / 2;
  return {
    left: `${left + offset}px`
  };
};
const alignXEnd = (anchor, offset) => {
  const xEnd = anchor.x + anchor.width;
  const right = document.documentElement.clientWidth - xEnd;
  return {
    right: `${right + offset}px`
  };
};
const alignXAuto = (anchor, target, offset) => {
  if (canAlignXCenter(anchor, target, offset)) {
    return alignXCenter(anchor, target, offset);
  }
  if (canAlignXStart(anchor, target, offset)) {
    return alignXStart(anchor, offset);
  }
  if (canAlignXEnd(anchor, target, offset)) {
    return alignXEnd(anchor, offset);
  }
  return void 0;
};
const alignX = (align, anchor, target, offset) => {
  if (align === "Start" && canAlignXStart(anchor, target, offset)) {
    return alignXStart(anchor, offset);
  }
  if (align === "Center" && canAlignXCenter(anchor, target, offset)) {
    return alignXCenter(anchor, target, offset);
  }
  if (align === "End" && canAlignXEnd(anchor, target, offset)) {
    return alignXEnd(anchor, offset);
  }
  return alignXAuto(anchor, target, offset);
};
const alignYStart = (anchor, offset) => ({
  top: `${anchor.y + offset}px`
});
const alignYCenter = (anchor, target, offset) => {
  const yCenter = anchor.y + anchor.height / 2;
  const top = yCenter - target.height / 2;
  return {
    top: `${top + offset}px`
  };
};
const alignYEnd = (anchor, offset) => {
  const yEnd = anchor.y + anchor.height;
  const bottom = document.documentElement.clientHeight - yEnd;
  return {
    bottom: `${bottom + offset}px`
  };
};
const alignYAuto = (anchor, target, offset) => {
  if (canAlignYCenter(anchor, target, offset)) {
    return alignYCenter(anchor, target, offset);
  }
  if (canAlignYStart(anchor, target, offset)) {
    return alignYStart(anchor, offset);
  }
  if (canAlignYEnd(anchor, target, offset)) {
    return alignYEnd(anchor, offset);
  }
  return void 0;
};
const alignY = (align, anchor, target, offset) => {
  if (align === "Start" && canAlignYStart(anchor, target, offset)) {
    return alignYStart(anchor, offset);
  }
  if (align === "Center" && canAlignYCenter(anchor, target, offset)) {
    return alignYCenter(anchor, target, offset);
  }
  if (align === "End" && canAlignYEnd(anchor, target, offset)) {
    return alignYEnd(anchor, offset);
  }
  return alignYAuto(anchor, target, offset);
};
const canPositionTop = (anchor, target, offset) => target.height + offset <= anchor.y;
const canPositionRight = (anchor, target, offset) => anchor.x + anchor.width + offset + target.width <= document.documentElement.clientWidth;
const canPositionBottom = (anchor, target, offset) => anchor.y + anchor.height + offset + target.height <= document.documentElement.clientHeight;
const canPositionLeft = (anchor, target, offset) => target.width + offset <= anchor.x;
const positionTop = (anchor, offset) => {
  const bottom = document.documentElement.clientHeight - anchor.y;
  return {
    bottom: `${bottom + offset}px`
  };
};
const positionRight = (anchor, offset) => {
  const left = anchor.x + anchor.width;
  return {
    left: `${left + offset}px`
  };
};
const positionBottom = (anchor, offset) => {
  const top = anchor.y + anchor.height;
  return {
    top: `${top + offset}px`
  };
};
const positionLeft = (anchor, offset) => {
  const right = document.documentElement.clientWidth - anchor.x;
  return {
    right: `${right + offset}px`
  };
};
const positionAuto = (align, anchor, target, offset, alignOffset) => {
  if (canPositionRight(anchor, target, offset)) {
    return {
      ...positionRight(anchor, offset),
      ...alignY(align, anchor, target, alignOffset)
    };
  }
  if (canPositionBottom(anchor, target, offset)) {
    return {
      ...positionBottom(anchor, offset),
      ...alignX(align, anchor, target, alignOffset)
    };
  }
  if (canPositionLeft(anchor, target, offset)) {
    return {
      ...positionLeft(anchor, offset),
      ...alignY(align, anchor, target, alignOffset)
    };
  }
  if (canPositionTop(anchor, target, offset)) {
    return {
      ...positionTop(anchor, offset),
      ...alignX(align, anchor, target, alignOffset)
    };
  }
  return {
    ...alignX(align, anchor, target, alignOffset)
  };
};
const getRelativeFixedPosition = (anchor, target, position, align, offset, alignOffset) => {
  if (position === "Top" && canPositionTop(anchor, target, offset)) {
    return {
      ...positionTop(anchor, offset),
      ...alignX(align, anchor, target, alignOffset)
    };
  }
  if (position === "Right" && canPositionRight(anchor, target, offset)) {
    return {
      ...positionRight(anchor, offset),
      ...alignY(align, anchor, target, alignOffset)
    };
  }
  if (position === "Bottom" && canPositionBottom(anchor, target, offset)) {
    return {
      ...positionBottom(anchor, offset),
      ...alignX(align, anchor, target, alignOffset)
    };
  }
  if (position === "Left" && canPositionLeft(anchor, target, offset)) {
    return {
      ...positionLeft(anchor, offset),
      ...alignY(align, anchor, target, alignOffset)
    };
  }
  return positionAuto(align, anchor, target, offset, alignOffset);
};
const percent = (min, max, value) => (value - min) / (max - min) * 100;
const as = (fc) => forwardRef(fc);
const reset_css_ts_vanilla = "";
var DefaultReset = "_1mqalmd1 _1mqalmd0";
var TextReset = "_1mqalmd0";
const selectorPreset_css_ts_vanilla = "";
var Disabled = "_1bugis91";
var FocusOutline = "_1bugis90";
const variant_css_ts_vanilla = "";
var CrossSizeVariant = { "50": "cpipac7", "100": "cpipac8", "200": "cpipac9", "300": "cpipaca", "400": "cpipacb", "500": "cpipacc", "600": "cpipacd", Inherit: "cpipac6" };
var RadiiVariant = { "0": "cpipac1", "300": "cpipac2", "400": "cpipac3", "500": "cpipac4", Inherit: "cpipac0", Pill: "cpipac5" };
const Avatar_css_ts_vanilla = "";
function _defineProperty(obj, key, value) {
  if (key in obj) {
    Object.defineProperty(obj, key, {
      value,
      enumerable: true,
      configurable: true,
      writable: true
    });
  } else {
    obj[key] = value;
  }
  return obj;
}
function ownKeys(object, enumerableOnly) {
  var keys = Object.keys(object);
  if (Object.getOwnPropertySymbols) {
    var symbols = Object.getOwnPropertySymbols(object);
    enumerableOnly && (symbols = symbols.filter(function(sym) {
      return Object.getOwnPropertyDescriptor(object, sym).enumerable;
    })), keys.push.apply(keys, symbols);
  }
  return keys;
}
function _objectSpread2(target) {
  for (var i = 1; i < arguments.length; i++) {
    var source = null != arguments[i] ? arguments[i] : {};
    i % 2 ? ownKeys(Object(source), true).forEach(function(key) {
      _defineProperty(target, key, source[key]);
    }) : Object.getOwnPropertyDescriptors ? Object.defineProperties(target, Object.getOwnPropertyDescriptors(source)) : ownKeys(Object(source)).forEach(function(key) {
      Object.defineProperty(target, key, Object.getOwnPropertyDescriptor(source, key));
    });
  }
  return target;
}
var shouldApplyCompound = (compoundCheck, selections, defaultVariants) => {
  for (var key of Object.keys(compoundCheck)) {
    var _selections$key;
    if (compoundCheck[key] !== ((_selections$key = selections[key]) !== null && _selections$key !== void 0 ? _selections$key : defaultVariants[key])) {
      return false;
    }
  }
  return true;
};
var createRuntimeFn = (config2) => (options) => {
  var className = config2.defaultClassName;
  var selections = _objectSpread2(_objectSpread2({}, config2.defaultVariants), options);
  for (var variantName in selections) {
    var _selections$variantNa;
    var variantSelection = (_selections$variantNa = selections[variantName]) !== null && _selections$variantNa !== void 0 ? _selections$variantNa : config2.defaultVariants[variantName];
    if (variantSelection != null) {
      var selection = variantSelection;
      if (typeof selection === "boolean") {
        selection = selection === true ? "true" : "false";
      }
      var selectionClassName = (
        // @ts-expect-error
        config2.variantClassNames[variantName][selection]
      );
      if (selectionClassName) {
        className += " " + selectionClassName;
      }
    }
  }
  for (var [compoundCheck, compoundClassName] of config2.compoundVariants) {
    if (shouldApplyCompound(compoundCheck, selections, config2.defaultVariants)) {
      className += " " + compoundClassName;
    }
  }
  return className;
};
var Avatar$1 = createRuntimeFn({ defaultClassName: "_1684mq52 _1mqalmd1 _1mqalmd0 _1bugis90 _1bugis91", variantClassNames: { size: { "200": "_1684mq53", "300": "_1684mq54", "400": "_1684mq55", "500": "_1684mq56" }, radii: { "0": "cpipac1", "300": "cpipac2", "400": "_1684mq51", "500": "cpipac4", Inherit: "cpipac0", Pill: "cpipac5" } }, defaultVariants: { size: "400", radii: "400" }, compoundVariants: [] });
var AvatarFallback$1 = "_1684mq5e _1mqalmd1 _1mqalmd0";
var AvatarImage$1 = "_1684mq5d _1mqalmd1 _1mqalmd0";
const Avatar = as(
  ({ as: AsAvatar = "span", size, radii, className, ...props }, ref) => /* @__PURE__ */ jsx(AsAvatar, { className: classNames(Avatar$1({ size, radii }), className), ...props, ref })
);
const AvatarImage = as(({ as: AsAvatarImage = "img", className, ...props }, ref) => /* @__PURE__ */ jsx(AsAvatarImage, { className: classNames(AvatarImage$1, className), ...props, ref }));
const AvatarFallback = as(
  ({ as: AsAvatarFallback = "span", className, ...props }, ref) => /* @__PURE__ */ jsx(AsAvatarFallback, { className: classNames(AvatarFallback$1, className), ...props, ref })
);
const Badge_css_ts_vanilla = "";
var Badge$1 = createRuntimeFn({ defaultClassName: "_13qe89m6 _1mqalmd1 _1mqalmd0 _1bugis90 _1bugis91", variantClassNames: { size: { "200": "_13qe89m7", "300": "_13qe89m8", "400": "_13qe89m9", "500": "_13qe89ma" }, variant: { Primary: "_13qe89mb", Secondary: "_13qe89mc", Success: "_13qe89md", Warning: "_13qe89me", Critical: "_13qe89mf" }, fill: { Solid: "_13qe89mg", Soft: "_13qe89mh", None: "_13qe89mi" }, outlined: { true: "_13qe89mj" }, radii: { "0": "cpipac1", "300": "cpipac2", "400": "cpipac3", "500": "cpipac4", Inherit: "cpipac0", Pill: "cpipac5" } }, defaultVariants: { size: "400", variant: "Primary", fill: "Soft", radii: "300" }, compoundVariants: [] });
const Badge = as(
  ({ as: AsBadge = "span", className, size, variant, fill, radii, outlined, ...props }, ref) => /* @__PURE__ */ jsx(
    AsBadge,
    {
      className: classNames(Badge$1({ size, variant, fill, radii, outlined }), className),
      ...props,
      ref
    }
  )
);
const Box_css_ts_vanilla = "";
var Box$1 = createRuntimeFn({ defaultClassName: "prxiv40 _1mqalmd1 _1mqalmd0", variantClassNames: { display: { Flex: "prxiv41", InlineFlex: "prxiv42" }, direction: { Inherit: "prxiv43", Row: "prxiv44", RowReverse: "prxiv45", Column: "prxiv46", ColumnReverse: "prxiv47" }, wrap: { Inherit: "prxiv48", NoWrap: "prxiv49", Wrap: "prxiv4a", WrapReverse: "prxiv4b" }, justifyContent: { Inherit: "prxiv4c", Start: "prxiv4d", End: "prxiv4e", Stretch: "prxiv4f", Center: "prxiv4g", Baseline: "prxiv4h", SpaceBetween: "prxiv4i", SpaceAround: "prxiv4j", SpaceEvenly: "prxiv4k" }, justifyItems: { Inherit: "prxiv4l", Start: "prxiv4m", End: "prxiv4n", Stretch: "prxiv4o", Center: "prxiv4p", Baseline: "prxiv4q" }, justifySelf: { Inherit: "prxiv4r", Start: "prxiv4s", End: "prxiv4t", Stretch: "prxiv4u", Center: "prxiv4v", Baseline: "prxiv4w" }, alignContent: { Inherit: "prxiv4x", Start: "prxiv4y", End: "prxiv4z", Stretch: "prxiv410", Center: "prxiv411", Baseline: "prxiv412", SpaceBetween: "prxiv413", SpaceAround: "prxiv414", SpaceEvenly: "prxiv415" }, alignItems: { Inherit: "prxiv416", Start: "prxiv417", End: "prxiv418", Stretch: "prxiv419", Center: "prxiv41a", Baseline: "prxiv41b" }, alignSelf: { Inherit: "prxiv41c", Start: "prxiv41d", End: "prxiv41e", Stretch: "prxiv41f", Center: "prxiv41g", Baseline: "prxiv41h" }, gap: { "0": "prxiv41i", "100": "prxiv41j", "200": "prxiv41k", "300": "prxiv41l", "400": "prxiv41m", "500": "prxiv41n", "600": "prxiv41o", "700": "prxiv41p", Inherit: "prxiv41q" }, grow: { No: "prxiv41r", Yes: "prxiv41s" }, shrink: { No: "prxiv41t", Yes: "prxiv41u" }, basis: { No: "prxiv41v", Yes: "prxiv41w" } }, defaultVariants: { display: "Flex" }, compoundVariants: [] });
const Box = as(
  ({
    as: AsBox = "div",
    className,
    display,
    direction,
    wrap,
    justifyContent,
    justifyItems,
    justifySelf,
    alignContent,
    alignItems,
    alignSelf,
    gap,
    grow,
    shrink,
    basis,
    ...props
  }, ref) => /* @__PURE__ */ jsx(
    AsBox,
    {
      className: classNames(
        Box$1({
          display,
          direction,
          wrap,
          justifyContent,
          justifyItems,
          justifySelf,
          alignContent,
          alignItems,
          alignSelf,
          gap,
          grow,
          shrink,
          basis
        }),
        className
      ),
      ...props,
      ref
    }
  )
);
const Button_css_ts_vanilla = "";
var Button$1 = createRuntimeFn({ defaultClassName: "epr39zd _1mqalmd1 _1mqalmd0 _1bugis90 _1bugis91", variantClassNames: { size: { "300": "epr39ze", "400": "epr39zf", "500": "epr39zg" }, variant: { Primary: "epr39zh", Secondary: "epr39zi", Success: "epr39zj", Warning: "epr39zk", Critical: "epr39zl" }, fill: { Solid: "epr39zm", Soft: "epr39zn", None: "epr39zo" }, outlined: { true: "epr39zp" }, radii: { "0": "cpipac1", "300": "cpipac2", "400": "cpipac3", "500": "cpipac4", Inherit: "cpipac0", Pill: "cpipac5" } }, defaultVariants: { size: "400", variant: "Primary", fill: "Solid", radii: "400" }, compoundVariants: [] });
const Button = as(
  ({
    as: AsButton = "button",
    className,
    size,
    variant,
    fill,
    outlined,
    radii,
    before,
    after,
    children,
    ...props
  }, ref) => /* @__PURE__ */ jsxs(
    AsButton,
    {
      className: classNames(Button$1({ size, variant, fill, outlined, radii }), className),
      "data-ui-before": before ? true : void 0,
      "data-ui-after": after ? true : void 0,
      ...props,
      ref,
      children: [
        before,
        children,
        after
      ]
    }
  )
);
const Icon_css_ts_vanilla = "";
var Icon$1 = createRuntimeFn({ defaultClassName: "_19nrl2w0 _1mqalmd1 _1mqalmd0", variantClassNames: { size: { "50": "cpipac7", "100": "cpipac8", "200": "cpipac9", "300": "cpipaca", "400": "cpipacb", "500": "cpipacc", "600": "cpipacd", Inherit: "cpipac6" } }, defaultVariants: { size: "400" }, compoundVariants: [] });
const Icon = forwardRef(
  ({ className, size, filled = false, src, ...props }, ref) => /* @__PURE__ */ jsx(
    "svg",
    {
      className: classNames(Icon$1({ size }), className),
      focusable: "false",
      viewBox: "0 0 24 24",
      fill: "none",
      xmlns: "http://www.w3.org/2000/svg",
      ...props,
      ref,
      children: src(filled)
    }
  )
);
const Icons = {
  Home: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M21 11.25V20.25C21 20.66 20.66 21 20.25 21H15C14.59 21 14.25 20.66 14.25 20.25V15.38C14.25 15.17 14.08 15 13.88 15H10.12C9.92 15 9.75 15.17 9.75 15.38V20.25C9.75 20.66 9.41 21 9 21H3.75C3.34 21 3 20.66 3 20.25V11.25C3 10.85 3.16 10.47 3.44 10.19L10.94 2.69C11.53 2.1 12.47 2.1 13.06 2.69L20.56 10.19C20.84 10.47 21 10.85 21 11.25Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M20.65 10.1 20.65 10.1Q21.13 10.58 21.12 11.25V20.25Q21.12 21.12 20.25 21.12H14.25Q13.38 21.12 13.38 20.25V15.12H10.62V20.25Q10.62 21.12 9.75 21.12H3.75Q2.88 21.12 2.88 20.25V11.25Q2.87 10.58 3.35 10.1L10.85 2.6Q12 1.45 13.15 2.6ZM19.38 19.38V11.3L12 3.93L4.62 11.3V19.38H8.88V14.25Q8.88 13.38 9.75 13.38H14.25Q15.12 13.38 15.12 14.25V19.38H19.38Z", fill: "currentColor" }),
  User: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M21.65 20.62C21.52 20.86 21.27 21 21 21H3C2.73 21 2.48 20.86 2.35 20.62C2.22 20.39 2.22 20.11 2.35 19.88C3.78 17.41 5.98 15.64 8.55 14.8C5.94 13.24 4.69 10.14 5.49 7.21C6.3 4.28 8.96 2.25 12 2.25C15.04 2.25 17.7 4.28 18.51 7.21C19.31 10.14 18.06 13.24 15.45 14.8C18.02 15.64 20.22 17.41 21.65 19.88C21.78 20.11 21.78 20.39 21.65 20.62Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M21.77 20.7Q21.52 21.15 21 21.14Q20.49 21.14 20.24 20.69Q17.46 15.88 12 15.88Q6.54 15.88 3.76 20.69Q3.51 21.14 3 21.14Q2.48 21.15 2.23 20.7Q1.98 20.25 2.24 19.81Q4.38 16.12 8.25 14.76Q4.02 12.09 5.37 7.17Q6.76 2.12 12 2.12Q17.24 2.12 18.63 7.17Q19.98 12.09 15.75 14.76Q19.62 16.13 21.76 19.81Q22.02 20.25 21.77 20.7ZM6.88 9Q6.88 11.12 8.38 12.62Q9.88 14.12 12 14.12Q14.12 14.12 15.62 12.62Q17.12 11.12 17.12 9Q17.12 6.88 15.62 5.38Q14.12 3.88 12 3.88Q9.88 3.88 8.38 5.38Q6.88 6.88 6.88 9ZM17.23 4.73Q16.26 3.4 14.73 2.82C15.7 3.25 16.56 3.91 17.23 4.73ZM9.27 2.82Q7.74 3.4 6.77 4.73C7.44 3.91 8.3 3.25 9.27 2.82ZM17.5 12.91Q18.53 11.62 18.68 9.99C18.52 11.04 18.12 12.04 17.5 12.91ZM5.32 9.99Q5.47 11.62 6.5 12.91C5.88 12.04 5.48 11.04 5.32 9.99Z", fill: "currentColor" }),
  UserPlus: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M13.5 14.78C15.43 15.42 17.17 16.6 18.57 18.27C18.76 18.49 18.8 18.8 18.68 19.07C18.56 19.33 18.29 19.5 18 19.5H2.25C1.96 19.5 1.7 19.33 1.57 19.06C1.45 18.8 1.49 18.49 1.68 18.27C3.08 16.6 4.82 15.42 6.76 14.78C4.34 13.28 3.22 10.35 4 7.62C4.78 4.88 7.28 3 10.13 3C12.98 3 15.48 4.88 16.26 7.62C17.04 10.35 15.92 13.28 13.5 14.78ZM24 12.75C24 13.16 23.66 13.5 23.25 13.5H21.75V15C21.75 15.41 21.41 15.75 21 15.75C20.59 15.75 20.25 15.41 20.25 15V13.5H18.75C18.34 13.5 18 13.16 18 12.75C18 12.34 18.34 12 18.75 12H20.25V10.5C20.25 10.09 20.59 9.75 21 9.75C21.41 9.75 21.75 10.09 21.75 10.5V12H23.25C23.66 12 24 12.34 24 12.75Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M18.67 18.19Q19.23 18.86 18.56 19.42Q17.89 19.98 17.33 19.31Q14.44 15.88 10.13 15.88Q5.81 15.88 2.92 19.31Q2.36 19.98 1.69 19.42Q1.41 19.19 1.38 18.83Q1.35 18.46 1.58 18.19Q3.63 15.75 6.47 14.75Q2.56 12.17 3.88 7.58Q5.22 2.87 10.12 2.87Q15.03 2.87 16.37 7.58Q17.69 12.17 13.78 14.75Q16.62 15.75 18.67 18.19ZM10.12 14.12Q12.09 14.12 13.48 12.73Q14.88 11.34 14.88 9.38Q14.88 7.41 13.48 6.02Q12.09 4.63 10.13 4.63Q8.16 4.62 6.77 6.02Q5.38 7.41 5.38 9.38Q5.38 11.34 6.77 12.73Q8.16 14.12 10.12 14.12ZM24.12 12.75Q24.12 13.62 23.25 13.62H21.88V15Q21.88 15.88 21 15.88Q20.12 15.88 20.12 15V13.62H18.75Q17.88 13.62 17.88 12.75Q17.88 11.88 18.75 11.88H20.12V10.5Q20.12 9.62 21 9.62Q21.88 9.62 21.88 10.5V11.88H23.25Q24.12 11.88 24.12 12.75ZM14.9 5.15Q14.08 4.13 12.87 3.62C13.64 3.99 14.33 4.51 14.9 5.15ZM7.38 3.62Q6.17 4.13 5.35 5.15C5.92 4.51 6.61 3.99 7.38 3.62ZM15.5 12.8Q16.26 11.73 16.41 10.43C16.27 11.27 15.96 12.08 15.5 12.8ZM3.84 10.43Q3.99 11.73 4.75 12.8C4.29 12.08 3.98 11.27 3.84 10.43Z", fill: "currentColor" }),
  Mail: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M21 4.5C21.41 4.5 21.75 4.84 21.75 5.25V18C21.75 18.83 21.08 19.5 20.25 19.5H3.75C2.92 19.5 2.25 18.83 2.25 18V5.25C2.25 4.84 2.59 4.5 3 4.5ZM20.25 18V6.96L12.51 14.05C12.22 14.32 11.78 14.32 11.49 14.05L3.75 6.96V18Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M21 4.38Q21.88 4.38 21.88 5.25V18Q21.88 19.62 20.25 19.62H3.75Q3.08 19.62 2.6 19.15Q2.12 18.67 2.13 18L2.12 5.25Q2.12 4.38 3 4.38ZM20.12 7.24 12.59 14.15Q12 14.69 11.41 14.15L3.88 7.24V17.88H20.12V7.24ZM18.75 6.12H5.25L12 12.31L18.75 6.12Z", fill: "currentColor" }),
  MailPlus: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M18.06 3.87C18.42 3.87 18.7 4.16 18.7 4.51V12.23Q18.65 12.23 18.6 12.23Q17.87 12.23 17.42 12.49V5.98L10.76 12.09C10.51 12.31 10.13 12.31 9.88 12.09L3.22 5.98V15.48H16.62V16.62H14.2Q13.66 16.62 13.27 16.77H3.22C2.51 16.77 1.93 16.19 1.93 15.48V4.51C1.93 4.16 2.22 3.87 2.58 3.87ZM23.77 18.6Q23.77 19.38 23 19.38H19.38V23Q19.38 23.77 18.6 23.77Q17.83 23.77 17.83 23V19.38H14.2Q13.43 19.38 13.43 18.6Q13.43 17.83 14.2 17.83H17.83V14.2Q17.83 13.43 18.6 13.43Q19.38 13.43 19.38 14.2V17.83H23Q23.77 17.83 23.77 18.6Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M18.06 3.74Q18.83 3.74 18.83 4.51V12.23Q18.72 12.23 18.6 12.23Q17.77 12.23 17.29 12.57V6.27L10.84 12.18Q10.32 12.66 9.8 12.18L3.35 6.27V15.35H16.62V16.62H14.2Q13.47 16.62 13.01 16.9H3.22Q1.81 16.9 1.81 15.48V4.51Q1.81 3.74 2.58 3.74ZM16.08 5.28H4.56L10.32 10.57ZM23.77 18.6Q23.77 19.38 23 19.38H19.38V23Q19.38 23.77 18.6 23.77Q17.83 23.77 17.83 23V19.38H14.2Q13.43 19.38 13.43 18.6Q13.43 17.83 14.2 17.83H17.83V14.2Q17.83 13.43 18.6 13.43Q19.38 13.43 19.38 14.2V17.83H23Q23.77 17.83 23.77 18.6Z", fill: "currentColor" }),
  Star: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M21.96 10.77 17.75 14.41 19.03 19.85C19.18 20.46 18.94 21.09 18.44 21.45C17.94 21.82 17.26 21.85 16.73 21.52L12 18.61L7.26 21.52C6.73 21.84 6.06 21.82 5.56 21.45C5.06 21.09 4.82 20.46 4.97 19.85L6.26 14.41L2.04 10.77C1.57 10.36 1.39 9.72 1.58 9.13C1.77 8.54 2.3 8.12 2.91 8.06L8.44 7.62L10.58 2.45C10.81 1.88 11.38 1.5 12 1.5C12.62 1.5 13.18 1.88 13.42 2.45L15.55 7.62L21.08 8.06C21.7 8.11 22.23 8.53 22.42 9.12C22.61 9.71 22.43 10.36 21.96 10.77Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M22.04 10.86 17.88 14.45 19.15 19.82Q19.41 20.9 18.51 21.55Q17.62 22.2 16.67 21.63L12 18.76L7.33 21.63Q6.38 22.21 5.48 21.56Q4.58 20.9 4.85 19.82L6.11 14.45L1.95 10.86Q1.12 10.14 1.46 9.09Q1.8 8.03 2.9 7.94L8.36 7.5L10.47 2.4Q10.89 1.38 12 1.38Q13.11 1.38 13.54 2.4L15.64 7.5L21.1 7.94Q22.2 8.03 22.54 9.08L22.54 9.08Q22.89 10.14 22.04 10.86ZM17.4 20.02 16.06 14.34Q15.93 13.82 16.34 13.47L20.75 9.66L14.97 9.2Q14.43 9.15 14.23 8.66L12 3.27L9.77 8.66Q9.57 9.15 9.04 9.2L3.25 9.67L7.66 13.48Q8.07 13.82 7.94 14.34L6.6 20.02L11.54 16.98Q12 16.7 12.46 16.98L17.4 20.02ZM17.49 20.14Q17.49 20.14 17.48 20.14Q17.49 20.14 17.5 20.13Q17.5 20.13 17.49 20.14Z", fill: "currentColor" }),
  PlusCircle: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M12 2.25C17.38 2.26 21.74 6.62 21.75 12C21.75 17.38 17.38 21.75 12 21.75C6.62 21.75 2.25 17.38 2.25 12C2.25 6.62 6.62 2.25 12 2.25ZM15.75 12.75C16.16 12.75 16.5 12.41 16.5 12C16.5 11.59 16.16 11.25 15.75 11.25H12.75V8.25C12.75 7.84 12.41 7.5 12 7.5C11.59 7.5 11.25 7.84 11.25 8.25V11.25H8.25C7.84 11.25 7.5 11.59 7.5 12C7.5 12.41 7.84 12.75 8.25 12.75H11.25V15.75C11.25 16.16 11.59 16.5 12 16.5C12.41 16.5 12.75 16.16 12.75 15.75V12.75Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M12 2.12Q16.09 2.13 18.98 5.02Q21.87 7.91 21.88 12Q21.88 16.09 18.98 18.98Q16.09 21.88 12 21.88Q7.91 21.88 5.02 18.98Q2.13 16.09 2.13 12Q2.12 7.91 5.02 5.02Q7.91 2.13 12 2.12ZM12 20.12H12Q15.36 20.12 17.74 17.74Q20.12 15.36 20.12 12Q20.12 8.63 17.75 6.25Q15.37 3.87 12 3.87Q8.63 3.88 6.25 6.25Q3.87 8.63 3.87 12Q3.88 15.37 6.25 17.75Q8.63 20.12 12 20.12ZM16.62 12Q16.62 12.88 15.75 12.88H12.88V15.75Q12.88 16.62 12 16.62Q11.12 16.62 11.12 15.75V12.88H8.25Q7.38 12.88 7.38 12Q7.38 11.12 8.25 11.12H11.12V8.25Q11.12 7.38 12 7.38Q12.88 7.38 12.88 8.25V11.12H15.75Q16.62 11.12 16.62 12Z", fill: "currentColor" }),
  Explore: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M12 2.25C17.38 2.26 21.74 6.62 21.75 12C21.75 17.38 17.38 21.75 12 21.75C6.62 21.75 2.25 17.38 2.25 12C2.25 6.62 6.62 2.25 12 2.25ZM16.84 7.67C16.91 7.52 16.88 7.35 16.77 7.23C16.65 7.12 16.48 7.09 16.33 7.16L10.33 10.16C10.26 10.2 10.2 10.26 10.16 10.33L7.16 16.33C7.09 16.48 7.12 16.65 7.23 16.77C7.35 16.88 7.52 16.91 7.67 16.84L13.67 13.84C13.74 13.8 13.8 13.74 13.84 13.67Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M12 2.12Q16.09 2.13 18.98 5.02Q21.87 7.91 21.88 12Q21.88 16.09 18.98 18.98Q16.09 21.88 12 21.88Q7.91 21.88 5.02 18.98Q2.13 16.09 2.13 12Q2.12 7.91 5.02 5.02Q7.91 2.13 12 2.12ZM12 20.12H12Q15.36 20.12 17.74 17.74Q20.12 15.36 20.12 12Q20.12 8.63 17.75 6.25Q15.37 3.87 12 3.87Q8.63 3.88 6.25 6.25Q3.87 8.63 3.87 12Q3.88 15.37 6.25 17.75Q8.63 20.12 12 20.12ZM16.11 6.72Q16.67 6.43 17.12 6.88Q17.57 7.33 17.28 7.89L14.28 13.89Q14.15 14.15 13.89 14.28L7.89 17.28Q7.71 17.37 7.5 17.38Q7.01 17.38 6.76 16.96Q6.5 16.54 6.72 16.11L9.72 10.11Q9.85 9.85 10.11 9.72ZM14.55 9.46 11.16 11.16 9.46 14.54 12.84 12.84 14.55 9.46Z", fill: "currentColor" }),
  Smile: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M12 2.25C17.38 2.26 21.74 6.62 21.75 12C21.75 17.38 17.38 21.75 12 21.75C6.62 21.75 2.25 17.38 2.25 12C2.25 6.62 6.62 2.25 12 2.25ZM16.4 14.62C16.55 14.39 16.55 14.1 16.42 13.86C16.29 13.62 16.03 13.47 15.76 13.47C15.48 13.48 15.23 13.63 15.1 13.88C14.4 15.08 13.3 15.75 12 15.75C10.7 15.75 9.6 15.09 8.9 13.88C8.77 13.63 8.52 13.48 8.24 13.47C7.97 13.47 7.71 13.62 7.58 13.86C7.45 14.1 7.45 14.39 7.6 14.62C8.57 16.29 10.17 17.25 12 17.25C13.83 17.25 15.43 16.29 16.4 14.62ZM8.62 9C8 9 7.5 9.5 7.5 10.12C7.5 10.75 8 11.25 8.62 11.25C9.25 11.25 9.75 10.75 9.75 10.12C9.75 9.5 9.25 9 8.62 9ZM15.38 11.25C16 11.25 16.5 10.75 16.5 10.12C16.5 9.5 16 9 15.38 9C14.75 9 14.25 9.5 14.25 10.12C14.25 10.75 14.75 11.25 15.38 11.25Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M12 2.12Q16.09 2.13 18.98 5.02Q21.87 7.91 21.88 12Q21.88 16.09 18.98 18.98Q16.09 21.88 12 21.88Q7.91 21.88 5.02 18.98Q2.13 16.09 2.13 12Q2.12 7.91 5.02 5.02Q7.91 2.13 12 2.12ZM12 20.12H12Q15.36 20.12 17.74 17.74Q20.12 15.36 20.12 12Q20.12 8.63 17.75 6.25Q15.37 3.87 12 3.87Q8.63 3.88 6.25 6.25Q3.87 8.63 3.87 12Q3.88 15.37 6.25 17.75Q8.63 20.12 12 20.12ZM16.51 14.69Q14.95 17.38 12 17.38Q9.05 17.38 7.49 14.69Q7.22 14.25 7.47 13.8Q7.72 13.34 8.25 13.35Q8.77 13.35 9.01 13.81Q10.06 15.62 12 15.62Q13.94 15.62 14.99 13.81Q15.17 13.5 15.52 13.4Q15.87 13.31 16.19 13.49Q16.5 13.67 16.6 14.02Q16.69 14.37 16.51 14.69ZM16.62 10.12Q16.62 11.38 15.38 11.38Q14.12 11.38 14.12 10.12Q14.12 8.88 15.38 8.88Q16.62 8.88 16.62 10.12ZM7.38 10.12Q7.38 8.88 8.62 8.88Q9.88 8.88 9.88 10.12Q9.88 11.38 8.62 11.38Q7.38 11.38 7.38 10.12Z", fill: "currentColor" }),
  SmilePlus: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M10.32 5.3C10.98 5.3 11.61 5.37 12.23 5.51Q12.23 5.56 12.23 5.6Q12.23 7.57 14.2 7.57H16.06C16.26 7.76 16.45 7.95 16.62 8.16V10Q16.62 11.94 18.53 11.97C18.64 12.53 18.7 13.1 18.7 13.68C18.7 18.31 14.95 22.07 10.32 22.07C5.69 22.07 1.93 18.31 1.93 13.68C1.93 9.05 5.69 5.3 10.32 5.3ZM23.77 5.6Q23.77 6.38 23 6.38H19.38V10Q19.38 10.78 18.6 10.78Q17.83 10.78 17.83 10V6.38H14.2Q13.43 6.38 13.43 5.6Q13.43 4.82 14.2 4.82H17.83V1.2Q17.83 0.43 18.6 0.43Q19.38 0.43 19.38 1.2V4.82H23Q23.77 4.82 23.77 5.6ZM14.1 15.94C14.23 15.74 14.24 15.48 14.12 15.28C14.01 15.07 13.79 14.94 13.55 14.95C13.31 14.95 13.1 15.08 12.99 15.29C12.38 16.33 11.44 16.91 10.32 16.91C9.2 16.91 8.26 16.33 7.65 15.29C7.54 15.08 7.33 14.95 7.09 14.95C6.85 14.94 6.63 15.07 6.52 15.28C6.4 15.48 6.41 15.74 6.54 15.94C7.37 17.37 8.75 18.19 10.32 18.19C11.89 18.19 13.27 17.37 14.1 15.94ZM7.42 11.1C6.88 11.1 6.45 11.53 6.45 12.07C6.45 12.6 6.88 13.03 7.42 13.03C7.95 13.03 8.39 12.6 8.39 12.07C8.39 11.53 7.95 11.1 7.42 11.1ZM13.22 13.03C13.76 13.03 14.19 12.6 14.19 12.07C14.19 11.53 13.76 11.1 13.22 11.1C12.69 11.1 12.26 11.53 12.26 12.07C12.26 12.6 12.69 13.03 13.22 13.03Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M10.32 5.17Q11.32 5.17 12.23 5.37Q12.23 5.48 12.23 5.6Q12.23 6.64 12.77 7.13Q11.63 6.71 10.32 6.71Q7.43 6.71 5.39 8.75Q3.35 10.79 3.35 13.68Q3.35 16.57 5.39 18.61Q7.43 20.65 10.32 20.65H10.32Q13.21 20.65 15.25 18.61Q17.29 16.57 17.29 13.68Q17.29 10.79 15.25 8.75Q14.5 8 13.64 7.53Q13.89 7.57 14.2 7.57H16.24Q16.29 7.62 16.33 7.67Q16.48 7.81 16.62 7.97V10Q16.62 11.98 18.6 11.98Q18.64 11.98 18.67 11.97Q18.83 12.79 18.83 13.68Q18.83 17.2 16.34 19.7Q13.84 22.19 10.32 22.19Q6.8 22.19 4.3 19.7Q1.81 17.2 1.81 13.68Q1.81 10.16 4.3 7.66Q6.8 5.17 10.32 5.17ZM23.77 5.6Q23.77 6.38 23 6.38H19.38V10Q19.38 10.78 18.6 10.78Q17.83 10.78 17.83 10V6.38H14.2Q13.43 6.38 13.43 5.6Q13.43 4.82 14.2 4.82H17.83V1.2Q17.83 0.43 18.6 0.43Q19.38 0.43 19.38 1.2V4.82H23Q23.77 4.82 23.77 5.6ZM14.21 16Q12.87 18.32 10.32 18.32Q7.77 18.32 6.43 16Q6.19 15.62 6.41 15.22Q6.63 14.82 7.09 14.82Q7.55 14.83 7.76 15.23Q8.66 16.78 10.32 16.78Q11.98 16.78 12.88 15.23Q13.26 14.56 13.93 14.95Q14.6 15.33 14.21 16ZM6.32 12.07Q6.32 10.98 7.42 10.98Q8.51 10.98 8.51 12.07Q8.51 13.16 7.42 13.16Q6.32 13.16 6.32 12.07ZM14.31 12.07Q14.31 13.16 13.22 13.16Q12.13 13.16 12.13 12.07Q12.13 10.98 13.22 10.98Q14.31 10.98 14.31 12.07Z", fill: "currentColor" }),
  Leaf: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M20.95 3.76C21.37 10.89 19.22 16.61 15.19 19.05C13.9 19.84 12.42 20.25 10.91 20.25Q10.75 20.25 10.59 20.24C9.27 20.2 7.93 19.85 6.6 19.21L5.03 20.78C4.88 20.93 4.68 21.01 4.47 21C4.26 20.99 4.07 20.9 3.93 20.74C3.68 20.43 3.7 19.98 3.99 19.7L5.32 18.37L14.03 9.53C14.32 9.24 14.32 8.76 14.03 8.47C13.73 8.18 13.26 8.18 12.97 8.47L5 16.56C4.91 16.65 4.78 16.69 4.65 16.66C4.53 16.64 4.42 16.55 4.38 16.42C4.01 15.46 3.8 14.44 3.76 13.41C3.69 11.79 4.11 10.19 4.95 8.81C7.39 4.78 13.11 2.63 20.24 3.05C20.62 3.07 20.93 3.38 20.95 3.76Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M21.07 3.75 21.07 3.75Q21.75 15.23 15.25 19.16Q13.25 20.38 10.91 20.38Q10.75 20.38 10.59 20.37Q8.36 20.29 6.13 19.11L4.37 20.87Q4.11 21.13 3.75 21.13Q3.39 21.13 3.13 20.87Q2.51 20.25 3.13 19.63L4.89 17.87Q3.71 15.64 3.63 13.41Q3.53 10.89 4.85 8.75Q8.77 2.25 20.25 2.93Q21.03 2.97 21.07 3.75ZM14.35 17.66Q19.68 14.43 19.36 4.64Q9.57 4.33 6.34 9.65Q4.43 12.8 6.2 16.57L14.38 8.38Q15 7.76 15.62 8.38Q16.24 9 15.62 9.62L7.44 17.8Q11.19 19.57 14.35 17.66ZM18.73 15.31Q19.66 13.76 20.2 11.77C19.83 13.08 19.33 14.26 18.73 15.31ZM12.22 3.81Q10.25 4.34 8.7 5.27C9.74 4.66 10.92 4.18 12.22 3.81Z", fill: "currentColor" }),
  Sticker: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M15.75 3C18.65 3 21 5.35 21 8.25V12.75C21 12.83 20.99 12.91 20.96 12.99C20.14 15.45 15.45 20.14 12.99 20.96C12.91 20.99 12.83 21 12.75 21H8.25C5.35 21 3 18.65 3 15.75V8.25C3 5.35 5.35 3 8.25 3ZM12.75 19.45C14.77 18.58 18.58 14.77 19.45 12.75H16.5C14.43 12.75 12.75 14.43 12.75 16.5Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M15.75 2.88Q17.98 2.88 19.55 4.45Q21.12 6.02 21.12 8.25V12.75Q21.12 12.89 21.08 13.03Q20.46 14.9 17.68 17.68Q14.9 20.46 13.03 21.08Q12.89 21.12 12.75 21.12H8.25Q6.02 21.12 4.45 19.55Q2.88 17.98 2.88 15.75L2.88 8.25Q2.88 6.02 4.45 4.45Q6.02 2.88 8.25 2.88L15.75 2.88ZM4.62 15.75Q4.62 16.66 4.85 17.34C5.23 18.13 5.87 18.77 6.66 19.15Q7.34 19.38 8.25 19.38H11.88V17.25Q11.88 15.02 13.45 13.45Q15.02 11.88 17.25 11.87L19.38 11.88V8.25Q19.38 7.34 19.15 6.66C18.77 5.87 18.13 5.23 17.34 4.85Q16.66 4.62 15.75 4.62H8.25Q7.34 4.62 6.66 4.85C5.87 5.23 5.23 5.87 4.85 6.66Q4.62 7.34 4.62 8.25ZM15.66 13.85C14.87 14.23 14.23 14.87 13.85 15.66Q13.62 16.34 13.62 17.25V18.82Q16.79 16.79 18.82 13.62H17.25Q16.34 13.62 15.66 13.85Z", fill: "currentColor" }),
  Delete: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M20.25 4.5C20.66 4.5 21 4.84 21 5.25C21 5.66 20.66 6 20.25 6H19.5V19.5C19.5 20.33 18.83 21 18 21H6C5.17 21 4.5 20.33 4.5 19.5V6H3.75C3.34 6 3 5.66 3 5.25C3 4.84 3.34 4.5 3.75 4.5H7.5V3.75C7.5 2.51 8.51 1.5 9.75 1.5H14.25C15.49 1.5 16.5 2.51 16.5 3.75V4.5ZM10.5 15.75V9.75C10.5 9.34 10.16 9 9.75 9C9.34 9 9 9.34 9 9.75V15.75C9 16.16 9.34 16.5 9.75 16.5C10.16 16.5 10.5 16.16 10.5 15.75ZM15 15.75V9.75C15 9.34 14.66 9 14.25 9C13.84 9 13.5 9.34 13.5 9.75V15.75C13.5 16.16 13.84 16.5 14.25 16.5C14.66 16.5 15 16.16 15 15.75ZM15 4.5V3.75C15 3.34 14.66 3 14.25 3H9.75C9.34 3 9 3.34 9 3.75V4.5Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M20.25 4.38Q21.12 4.38 21.12 5.25Q21.12 6.12 20.25 6.12H19.62V19.5Q19.62 21.12 18 21.12H6Q4.38 21.12 4.38 19.5V6.12H3.75Q2.88 6.12 2.88 5.25Q2.88 4.38 3.75 4.38H7.38V3.75Q7.38 1.38 9.75 1.37L14.25 1.38Q16.62 1.38 16.62 3.75V4.38ZM17.88 19.38V6.12H6.12V19.38H17.88ZM10.62 9.75V15.75Q10.62 16.62 9.75 16.62Q8.88 16.62 8.88 15.75V9.75Q8.88 8.88 9.75 8.88Q10.62 8.88 10.62 9.75ZM15.12 9.75V15.75Q15.12 16.62 14.25 16.62Q13.38 16.62 13.38 15.75V9.75Q13.38 8.88 14.25 8.88Q15.12 8.88 15.12 9.75ZM9.12 3.75V4.38H14.88V3.75Q14.88 3.12 14.25 3.12H9.75Q9.12 3.12 9.12 3.75ZM15.97 2.3Q15.85 2.15 15.7 2.03C15.8 2.11 15.89 2.2 15.97 2.3ZM8.3 2.03Q8.15 2.15 8.03 2.3C8.11 2.2 8.2 2.11 8.3 2.03Z", fill: "currentColor" }),
  Phone: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M21.74 16.41C21.39 19.04 19.15 21 16.5 21C9.06 21 3 14.94 3 7.5C3 4.85 4.96 2.61 7.59 2.26C8.25 2.18 8.88 2.54 9.14 3.15L11.12 7.57V7.59C11.32 8.05 11.28 8.58 11.01 9C10.99 9.03 10.97 9.05 10.95 9.07L9 11.39C9.7 12.81 11.19 14.29 12.64 15L14.92 13.05C14.94 13.04 14.97 13.02 14.99 13C15.41 12.72 15.95 12.67 16.41 12.87L16.43 12.88L20.84 14.86C21.45 15.12 21.82 15.75 21.74 16.41Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M20.9 14.74 20.9 14.74Q22.01 15.22 21.86 16.43Q21.24 21.13 16.5 21.12Q10.87 21.12 6.87 17.13Q2.88 13.13 2.88 7.5Q2.87 2.76 7.57 2.14Q8.78 1.99 9.26 3.1L11.24 7.53Q11.25 7.54 11.25 7.56Q11.58 8.35 11.11 9.07Q11.08 9.11 11.05 9.15Q11.05 9.15 11.05 9.15L9.15 11.41Q10.31 13.7 12.63 14.85L14.84 12.96Q14.88 12.93 14.93 12.9Q15.66 12.41 16.47 12.76Q16.47 12.76 16.47 12.76L16.48 12.76ZM16.5 19.38Q17.62 19.38 18.4 18.99C18.82 18.75 19.19 18.43 19.49 18.04Q19.96 17.35 20.11 16.3L15.85 14.4L13.64 16.29Q13.6 16.32 13.55 16.35Q12.79 16.86 11.95 16.47Q8.98 15.03 7.54 12.09Q7.14 11.26 7.64 10.49Q7.67 10.45 7.71 10.4L9.59 8.15L7.69 3.89Q6.64 4.04 5.95 4.52C5.57 4.81 5.25 5.18 5.01 5.59Q4.62 6.37 4.62 7.5Q4.63 12.42 8.11 15.89Q11.58 19.37 16.5 19.38ZM18.58 20.58Q20.27 20.02 21.05 18.41C20.48 19.38 19.61 20.14 18.58 20.58ZM5.58 2.95Q3.98 3.73 3.42 5.42C3.86 4.39 4.62 3.53 5.58 2.95Z", fill: "currentColor" }),
  PhoneDown: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M22.15 15.17C21.74 15.69 21.04 15.89 20.43 15.65L15.83 14.02L15.81 14.01C15.34 13.82 15 13.41 14.9 12.92L14.31 10.13C12.8 9.62 11.16 9.62 9.66 10.14L9.1 12.91C9 13.41 8.66 13.82 8.19 14.01L8.16 14.02L3.57 15.65C3.4 15.71 3.22 15.75 3.03 15.75C2.57 15.75 2.13 15.54 1.85 15.17C0.23 13.09 0.41 10.33 2.29 8.45C7.55 3.19 16.44 3.19 21.71 8.45C23.59 10.32 23.77 13.09 22.15 15.17ZM20.25 18C20.66 18 21 18.34 21 18.75C21 19.16 20.66 19.5 20.25 19.5H3.75C3.34 19.5 3 19.16 3 18.75C3 18.34 3.34 18 3.75 18Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M21.8 8.36Q25.06 11.62 22.25 15.25Q21.51 16.2 20.39 15.77L15.8 14.14L15.77 14.13Q14.96 13.8 14.78 12.95L14.21 10.23Q11.99 9.49 9.77 10.24L9.23 12.93Q9.06 13.8 8.24 14.13L8.21 14.14L3.62 15.77Q3.33 15.88 3.03 15.88Q2.24 15.88 1.75 15.25Q-1.06 11.62 2.2 8.36Q6.18 4.38 12 4.38Q17.82 4.38 21.8 8.36ZM20.93 14.1Q22.7 11.74 20.56 9.6Q17.08 6.12 12 6.12Q6.92 6.12 3.44 9.6Q1.3 11.73 3.07 14.1L7.53 12.53L8.07 9.83Q8.24 8.92 9.11 8.61Q11.98 7.62 14.85 8.6Q15.72 8.91 15.9 9.8L16.47 12.52L20.93 14.1ZM21.12 18.77Q21.11 19.62 20.25 19.62H3.75Q2.88 19.62 2.88 18.75Q2.88 17.88 3.75 17.88H20.25Q21.12 17.88 21.12 18.75Q21.12 18.76 21.12 18.77ZM0.99 10.54Q0.52 11.72 0.83 12.95C0.68 12.15 0.74 11.32 0.99 10.54ZM23.17 12.95Q23.48 11.72 23.01 10.54C23.26 11.32 23.32 12.14 23.17 12.95Z", fill: "currentColor" }),
  Headphone: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M21.75 12V17.25C21.75 18.49 20.74 19.5 19.5 19.5H18C16.76 19.5 15.75 18.49 15.75 17.25V13.5C15.75 12.26 16.76 11.25 18 11.25H20.22C19.84 7.02 16.31 3.77 12.06 3.75H12C7.73 3.75 4.17 7 3.78 11.25H6C7.24 11.25 8.25 12.26 8.25 13.5V17.25C8.25 18.49 7.24 19.5 6 19.5H4.5C3.26 19.5 2.25 18.49 2.25 17.25V12C2.25 8.05 4.64 4.49 8.29 2.99C11.94 1.48 16.14 2.33 18.93 5.12C20.74 6.95 21.76 9.42 21.75 12Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M19.02 5.04 19.02 5.04Q21.89 7.93 21.88 12V17.25Q21.88 19.62 19.5 19.62H18Q15.62 19.62 15.62 17.25V13.5Q15.62 11.12 18 11.12H20.08Q19.77 8.09 17.51 6.01Q15.2 3.89 12.06 3.87L12 3.88Q8.85 3.87 6.52 6Q4.25 8.08 3.92 11.12H6Q8.38 11.12 8.38 13.5V17.25Q8.38 19.62 6 19.62H4.5Q2.13 19.62 2.12 17.25L2.12 12Q2.12 7.91 5.02 5.02Q7.91 2.13 12 2.13L12.07 2.12Q16.15 2.14 19.02 5.04ZM6 12.88H3.88V17.25Q3.88 17.88 4.5 17.88H6Q6.62 17.88 6.62 17.25V13.5Q6.62 12.88 6 12.88ZM20.12 17.25V12.88H18Q17.38 12.88 17.38 13.5V17.25Q17.38 17.88 18 17.88H19.5Q20.12 17.88 20.12 17.25ZM7.45 11.78C7.55 11.86 7.64 11.95 7.72 12.05Q7.6 11.9 7.45 11.78ZM16.55 11.78Q16.4 11.9 16.28 12.05C16.36 11.95 16.45 11.86 16.55 11.78ZM7.72 18.7C7.64 18.8 7.55 18.89 7.45 18.97Q7.6 18.85 7.72 18.7ZM3.05 18.97C2.95 18.89 2.86 18.8 2.78 18.7Q2.9 18.85 3.05 18.97ZM16.28 18.7Q16.4 18.85 16.55 18.97C16.45 18.89 16.36 18.8 16.28 18.7ZM20.95 18.97Q21.1 18.85 21.22 18.7C21.14 18.8 21.05 18.89 20.95 18.97Z", fill: "currentColor" }),
  HeadphoneMute: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M21.75 12V17.25C21.75 17.83 21.53 18.35 21.18 18.75Q21.17 18.74 21.16 18.74L15.84 12.88C16.11 11.94 16.97 11.25 18 11.25H20.22C19.84 7.02 16.31 3.77 12.06 3.75H12C10.68 3.75 9.43 4.06 8.32 4.61L7.29 3.47C7.61 3.29 7.94 3.13 8.29 2.99C11.94 1.48 16.14 2.33 18.93 5.12C20.74 6.95 21.76 9.42 21.75 12ZM3.96 6.5 4.99 7.64C4.33 8.7 3.9 9.93 3.78 11.25H6C7.24 11.25 8.25 12.26 8.25 13.5V17.25C8.25 18.49 7.24 19.5 6 19.5H4.5C3.26 19.5 2.25 18.49 2.25 17.25V12C2.25 9.99 2.87 8.08 3.96 6.5ZM5.05 3.25 20.05 19.75Q20.56 20.3 20 20.8Q19.45 21.31 18.95 20.75L3.95 4.25Q3.44 3.7 4 3.2Q4.55 2.69 5.05 3.25Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M3.86 6.39 5.07 7.72Q4.12 9.24 3.92 11.12H6Q8.38 11.12 8.38 13.5V17.25Q8.38 19.62 6 19.62H4.5Q2.13 19.62 2.12 17.25L2.12 12Q2.12 8.83 3.86 6.39ZM19.02 5.04 19.02 5.04Q21.89 7.93 21.88 12V17.25Q21.88 18.36 21.35 18.96Q21.27 18.85 21.18 18.75Q21.2 18.73 21.22 18.7C21.2 18.72 21.19 18.73 21.18 18.75Q21.17 18.74 21.16 18.74L20.08 17.54Q20.12 17.42 20.12 17.25V12.88H18Q17.38 12.88 17.38 13.5V14.57L15.7 12.73Q16.05 11.12 18 11.12H20.08Q19.77 8.09 17.51 6.01Q15.2 3.89 12.06 3.87L12 3.88Q10.04 3.87 8.4 4.7L7.18 3.35Q9.34 2.13 12 2.13L12.07 2.12Q16.15 2.14 19.02 5.04ZM5.05 3.25 20.05 19.75Q20.56 20.3 20 20.8Q19.45 21.31 18.95 20.75L3.95 4.25Q3.44 3.7 4 3.2Q4.55 2.69 5.05 3.25ZM6 12.88H3.88V17.25Q3.88 17.88 4.5 17.88H6Q6.62 17.88 6.62 17.25V13.5Q6.62 12.88 6 12.88ZM7.45 11.78C7.55 11.86 7.64 11.95 7.72 12.05Q7.6 11.9 7.45 11.78ZM7.72 18.7C7.64 18.8 7.55 18.89 7.45 18.97Q7.6 18.85 7.72 18.7ZM16.55 11.78Q16.4 11.9 16.28 12.05C16.36 11.95 16.45 11.86 16.55 11.78ZM3.05 18.97C2.95 18.89 2.86 18.8 2.78 18.7Q2.9 18.85 3.05 18.97Z", fill: "currentColor" }),
  Send: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M22.5 11.99C22.5 12.53 22.21 13.04 21.73 13.3L5.99 22.3C5.76 22.43 5.51 22.5 5.25 22.5C4.76 22.5 4.31 22.26 4.03 21.86C3.75 21.47 3.68 20.96 3.84 20.5L6.38 13.01C6.43 12.85 6.57 12.75 6.72 12.75H13.5C13.71 12.75 13.91 12.66 14.05 12.51C14.19 12.36 14.26 12.16 14.25 11.95C14.21 11.55 13.88 11.25 13.48 11.25H6.73C6.56 11.25 6.42 11.15 6.37 10.99L3.84 3.5C3.63 2.91 3.81 2.26 4.29 1.86C4.77 1.46 5.44 1.39 5.99 1.69L21.74 10.68C22.21 10.95 22.5 11.45 22.5 11.99Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M6.58 12 3.72 3.54Q3.35 2.48 4.21 1.76Q5.07 1.04 6.05 1.59L21.76 10.56Q21.78 10.56 21.8 10.57Q22.63 11.04 22.63 11.99Q22.63 12.94 21.8 13.41L6.06 22.41Q5.68 22.62 5.25 22.62Q4.41 22.62 3.92 21.94Q3.44 21.25 3.72 20.46L6.58 12ZM20.75 11.98 5.47 3.27 8.13 11.12H13.5Q14.38 11.12 14.38 12Q14.38 12.88 13.5 12.88H8.13L5.47 20.73L20.75 11.98Z", fill: "currentColor" }),
  Bell: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M20.79 16.49C21.06 16.96 21.07 17.53 20.8 18C20.53 18.46 20.04 18.75 19.5 18.75H15.67C15.32 20.5 13.78 21.75 12 21.75C10.22 21.75 8.68 20.5 8.33 18.75H4.5C3.96 18.75 3.47 18.46 3.2 18C2.93 17.53 2.93 16.96 3.21 16.49C3.73 15.6 4.5 13.06 4.5 9.75C4.5 5.61 7.86 2.25 12 2.25C16.14 2.25 19.5 5.61 19.5 9.75C19.5 13.06 20.27 15.6 20.79 16.49ZM12 20.25C12.95 20.25 13.8 19.65 14.12 18.75H9.88C10.2 19.65 11.05 20.25 12 20.25Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M20.9 16.43Q21.38 17.24 20.91 18.06Q20.44 18.87 19.5 18.88H15.78Q15.11 21.87 12 21.87Q8.89 21.87 8.22 18.88H4.5Q3.56 18.87 3.09 18.06Q2.62 17.24 3.1 16.43Q4.38 14.23 4.38 9.75Q4.38 6.59 6.61 4.36Q8.84 2.12 12 2.12Q15.16 2.12 17.39 4.36Q19.62 6.59 19.62 9.75Q19.62 14.23 20.9 16.43ZM4.71 17.12H19.29Q17.88 14.53 17.88 9.75Q17.88 7.32 16.15 5.6Q14.43 3.88 12 3.88Q9.57 3.88 7.85 5.6Q6.12 7.32 6.12 9.75Q6.12 14.53 4.71 17.12ZM12 20.12H12Q13.41 20.12 13.94 18.88H10.06Q10.59 20.12 12 20.12Z", fill: "currentColor" }),
  BellRing: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M20.79 16.49C21.07 16.96 21.07 17.53 20.8 18C20.53 18.46 20.04 18.75 19.5 18.75H15.68C15.32 20.5 13.78 21.75 12 21.75C10.22 21.75 8.68 20.5 8.32 18.75H4.5C3.96 18.75 3.47 18.46 3.2 18C2.93 17.53 2.94 16.96 3.21 16.49C4.05 15.04 4.5 12.96 4.5 10.5C4.5 6.36 7.86 3 12 3C16.14 3 19.5 6.36 19.5 10.5C19.5 12.96 19.95 15.04 20.79 16.49ZM3.35 6.75C3.09 6.75 2.84 6.61 2.71 6.39C2.57 6.17 2.56 5.89 2.68 5.66C3.53 4.01 4.79 2.61 6.35 1.62C6.7 1.39 7.16 1.5 7.38 1.85C7.61 2.2 7.5 2.66 7.15 2.88C5.81 3.74 4.73 4.93 4.01 6.34C3.88 6.59 3.63 6.75 3.35 6.75ZM21 6.67C20.63 6.86 20.18 6.71 19.99 6.34C19.27 4.93 18.19 3.74 16.85 2.88C16.5 2.66 16.4 2.2 16.62 1.85C16.84 1.5 17.3 1.39 17.65 1.62C19.21 2.61 20.48 4.01 21.32 5.66C21.51 6.02 21.37 6.47 21 6.67ZM14.12 18.75H9.88C10.2 19.65 11.05 20.25 12 20.25C12.95 20.25 13.8 19.65 14.12 18.75Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M20.9 16.43 20.9 16.43Q21.38 17.24 20.91 18.06Q20.44 18.87 19.5 18.88H15.78Q15.12 21.88 12 21.88Q8.88 21.88 8.22 18.88H4.5Q3.56 18.87 3.09 18.06Q2.63 17.24 3.1 16.43Q4.38 14.23 4.38 10.5Q4.38 7.34 6.61 5.11Q8.84 2.88 12 2.88Q15.16 2.88 17.39 5.11Q19.62 7.34 19.62 10.5Q19.62 14.23 20.9 16.43ZM19.29 17.12Q17.88 14.56 17.88 10.5Q17.88 8.07 16.15 6.35Q14.43 4.62 12 4.62Q9.57 4.62 7.85 6.35Q6.12 8.07 6.12 10.5Q6.12 14.55 4.71 17.12H19.29ZM21.06 6.78Q20.28 7.18 19.88 6.4Q18.8 4.27 16.79 2.99Q16.48 2.8 16.4 2.44Q16.32 2.09 16.51 1.78Q16.98 1.04 17.72 1.51Q20.13 3.05 21.43 5.6Q21.83 6.37 21.06 6.78ZM3.35 6.88Q2.86 6.87 2.6 6.45Q2.34 6.03 2.57 5.6Q3.87 3.05 6.28 1.51Q6.59 1.32 6.94 1.4Q7.3 1.48 7.49 1.78Q7.96 2.52 7.22 2.99Q5.2 4.27 4.12 6.4Q3.88 6.87 3.35 6.88ZM13.94 18.88H10.06Q10.59 20.12 12 20.12Q13.41 20.12 13.94 18.88Z", fill: "currentColor" }),
  BellPing: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M20.79 16.49C21.06 16.96 21.07 17.53 20.8 18C20.53 18.46 20.04 18.75 19.5 18.75H15.67C15.32 20.5 13.78 21.75 12 21.75C10.22 21.75 8.68 20.5 8.33 18.75H4.5C3.96 18.75 3.47 18.46 3.2 18C2.93 17.53 2.93 16.96 3.21 16.49C3.73 15.6 4.5 13.06 4.5 9.75C4.5 5.61 7.86 2.25 12 2.25C12.89 2.25 13.75 2.41 14.55 2.69Q14 3.73 14 5Q14 7.07 15.46 8.54Q16.93 10 19 10Q19.26 10 19.5 9.98C19.54 13.18 20.29 15.62 20.79 16.49ZM22.5 5C22.5 6.93 20.93 8.5 19 8.5C17.07 8.5 15.5 6.93 15.5 5C15.5 3.07 17.07 1.5 19 1.5C20.93 1.5 22.5 3.07 22.5 5ZM12 20.25C12.95 20.25 13.8 19.65 14.12 18.75H9.88C10.2 19.65 11.05 20.25 12 20.25Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M20.9 16.43Q21.38 17.24 20.91 18.06Q20.44 18.87 19.5 18.88H15.78Q15.11 21.87 12 21.87Q8.89 21.87 8.22 18.88H4.5Q3.56 18.87 3.09 18.06Q2.62 17.24 3.1 16.43Q4.38 14.23 4.38 9.75Q4.38 6.59 6.61 4.36Q8.84 2.12 12 2.12Q13.4 2.12 14.62 2.56Q14.18 3.33 14.05 4.23Q13.1 3.88 12 3.88Q9.57 3.88 7.85 5.6Q6.12 7.32 6.12 9.75Q6.12 14.53 4.71 17.12H19.29Q17.89 14.57 17.88 9.88Q18.41 10 19 10Q19.32 10 19.63 9.97Q19.66 14.29 20.9 16.43ZM22.5 5C22.5 6.93 20.93 8.5 19 8.5C17.07 8.5 15.5 6.93 15.5 5C15.5 3.07 17.07 1.5 19 1.5C20.93 1.5 22.5 3.07 22.5 5ZM12 20.12H12Q13.41 20.12 13.94 18.88H10.06Q10.59 20.12 12 20.12Z", fill: "currentColor" }),
  BellMute: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M20.06 19.75C20.33 20.05 20.31 20.53 20 20.81C19.7 21.08 19.22 21.06 18.94 20.75L17.12 18.75H15.67C15.32 20.5 13.78 21.76 12 21.76C10.21 21.76 8.67 20.5 8.32 18.75H4.49C3.97 18.75 3.49 18.48 3.22 18.04C2.93 17.56 2.93 16.96 3.21 16.47C3.73 15.56 4.49 13.04 4.49 9.75C4.49 8.43 4.84 7.13 5.51 5.99L3.94 4.25C3.75 4.06 3.69 3.78 3.77 3.52C3.85 3.26 4.07 3.07 4.33 3.01C4.59 2.95 4.87 3.04 5.05 3.25ZM20.8 18C20.77 18.05 20.72 18.08 20.66 18.09C20.61 18.09 20.55 18.07 20.52 18.03L7.81 4.05C7.73 3.97 7.7 3.86 7.72 3.75C7.73 3.64 7.79 3.55 7.88 3.49C9.13 2.66 10.61 2.23 12.11 2.25C16.22 2.31 19.48 5.73 19.5 9.84C19.51 13.11 20.28 15.61 20.8 16.49C21.07 16.96 21.07 17.53 20.8 18ZM14.12 18.75H9.87C10.19 19.65 11.04 20.25 12 20.25C12.95 20.25 13.8 19.65 14.12 18.75Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M5.15 3.16 20.15 19.66Q20.49 20.03 20.34 20.52Q20.19 21.01 19.69 21.11Q19.19 21.22 18.85 20.84L17.07 18.88H15.78Q15.12 21.88 12 21.88Q8.88 21.88 8.22 18.88H4.5Q3.56 18.87 3.09 18.06Q2.62 17.24 3.1 16.43Q4.38 14.23 4.38 9.75Q4.37 7.74 5.36 6L3.85 4.34Q3.51 3.97 3.66 3.48Q3.81 2.99 4.31 2.89Q4.81 2.78 5.15 3.16L5.15 3.16ZM6.62 7.38Q6.12 8.51 6.12 9.75Q6.12 14.53 4.71 17.12H15.48L6.62 7.38ZM20.11 16.92Q19.95 16.98 19.79 16.98Q19.19 16.98 18.97 16.43Q17.88 13.63 17.88 9.75Q17.88 6.37 14.96 4.67Q12.04 2.97 9.1 4.64Q8.35 5.05 7.92 4.3Q7.5 3.56 8.24 3.12Q12.05 0.95 15.84 3.16Q19.63 5.37 19.62 9.75Q19.62 13.3 20.6 15.79Q20.92 16.59 20.13 16.91Q20.12 16.92 20.11 16.92ZM12 20.12H12Q13.41 20.12 13.94 18.88H10.06Q10.59 20.12 12 20.12Z", fill: "currentColor" }),
  Message: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M20.25 4.5C21.08 4.5 21.75 5.17 21.75 6V18C21.75 18.83 21.08 19.5 20.25 19.5H7.78L4.72 22.14L4.71 22.15C4.44 22.37 4.1 22.5 3.75 22.5C3.53 22.5 3.32 22.45 3.12 22.36C2.59 22.12 2.25 21.58 2.25 21V6C2.25 5.17 2.92 4.5 3.75 4.5ZM15 11.25C15.41 11.25 15.75 10.91 15.75 10.5C15.75 10.09 15.41 9.75 15 9.75H9C8.59 9.75 8.25 10.09 8.25 10.5C8.25 10.91 8.59 11.25 9 11.25ZM15 14.25C15.41 14.25 15.75 13.91 15.75 13.5C15.75 13.09 15.41 12.75 15 12.75H9C8.59 12.75 8.25 13.09 8.25 13.5C8.25 13.91 8.59 14.25 9 14.25Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M20.25 4.38Q21.88 4.38 21.88 6V18Q21.88 19.62 20.25 19.62H7.83L4.8 22.23Q4.8 22.24 4.8 22.24L4.79 22.24Q4.34 22.62 3.75 22.62Q3.39 22.62 3.06 22.47Q2.12 22.04 2.13 21L2.12 6Q2.12 4.38 3.75 4.38ZM3.88 6.12V20.73L6.93 18.09Q7.17 17.88 7.5 17.88H20.12V6.12H3.88ZM8.12 10.5Q8.12 9.62 9 9.62H15Q15.88 9.62 15.88 10.5Q15.88 11.38 15 11.38H9Q8.12 11.38 8.12 10.5ZM8.12 13.5Q8.12 12.62 9 12.62H15Q15.88 12.62 15.88 13.5Q15.88 14.38 15 14.38H9Q8.12 14.38 8.12 13.5Z", fill: "currentColor" }),
  MessageUnread: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M21.75 9.19V18C21.75 18.83 21.08 19.5 20.25 19.5H7.78L4.72 22.14L4.71 22.15C4.44 22.37 4.1 22.5 3.75 22.5C3.53 22.5 3.32 22.45 3.12 22.36C2.59 22.12 2.25 21.58 2.25 21V6C2.25 5.17 2.92 4.5 3.75 4.5H14.02Q14 4.75 14 5Q14 7.07 15.46 8.54Q16.93 10 19 10Q20.54 10 21.75 9.19ZM22.5 5C22.5 6.93 20.93 8.5 19 8.5C17.07 8.5 15.5 6.93 15.5 5C15.5 3.07 17.07 1.5 19 1.5C20.93 1.5 22.5 3.07 22.5 5ZM15 11.25C15.41 11.25 15.75 10.91 15.75 10.5C15.75 10.09 15.41 9.75 15 9.75H9C8.59 9.75 8.25 10.09 8.25 10.5C8.25 10.91 8.59 11.25 9 11.25ZM15 14.25C15.41 14.25 15.75 13.91 15.75 13.5C15.75 13.09 15.41 12.75 15 12.75H9C8.59 12.75 8.25 13.09 8.25 13.5C8.25 13.91 8.59 14.25 9 14.25Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M3.88 6.12V20.73L6.93 18.09Q7.17 17.88 7.5 17.88H20.12V9.88Q21.08 9.67 21.88 9.1V18Q21.88 19.62 20.25 19.62H7.83L4.8 22.23Q4.8 22.24 4.8 22.24L4.79 22.24Q4.34 22.62 3.75 22.62Q3.39 22.62 3.06 22.47Q2.12 22.04 2.13 21L2.12 6Q2.12 4.38 3.75 4.38H14.03Q14 4.68 14 5Q14 5.59 14.12 6.12ZM22.5 5C22.5 6.93 20.93 8.5 19 8.5C17.07 8.5 15.5 6.93 15.5 5C15.5 3.07 17.07 1.5 19 1.5C20.93 1.5 22.5 3.07 22.5 5ZM8.12 10.5Q8.12 9.62 9 9.62H15Q15.88 9.62 15.88 10.5Q15.88 11.38 15 11.38H9Q8.12 11.38 8.12 10.5ZM8.12 13.5Q8.12 12.62 9 12.62H15Q15.88 12.62 15.88 13.5Q15.88 14.38 15 14.38H9Q8.12 14.38 8.12 13.5Z", fill: "currentColor" }),
  Setting: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M22.31 10.05C22.56 11.34 22.56 12.66 22.31 13.94C22.27 14.16 22.13 14.34 21.94 14.45L19.15 16.04L19.13 19.2C19.13 19.42 19.04 19.63 18.87 19.77C17.86 20.63 16.69 21.29 15.43 21.71C15.35 21.74 15.27 21.75 15.19 21.75C15.06 21.75 14.94 21.72 14.82 21.66L12 20.08L9.18 21.66C8.99 21.76 8.77 21.78 8.57 21.71C7.31 21.29 6.14 20.63 5.13 19.78C4.96 19.63 4.86 19.43 4.86 19.21L4.85 16.05L2.06 14.46C1.87 14.35 1.73 14.17 1.69 13.95C1.43 12.67 1.43 11.34 1.69 10.06C1.73 9.84 1.87 9.66 2.06 9.55L4.85 7.96L4.87 4.8C4.87 4.58 4.96 4.37 5.13 4.23C6.14 3.37 7.31 2.71 8.57 2.29C8.77 2.22 8.99 2.24 9.18 2.34L12 3.92L14.82 2.35C15.01 2.24 15.23 2.22 15.43 2.29C16.69 2.71 17.85 3.37 18.87 4.23C19.04 4.37 19.13 4.58 19.13 4.8L19.15 7.95L21.94 9.54C22.13 9.65 22.26 9.84 22.31 10.05ZM12 15.75C14.07 15.75 15.75 14.07 15.75 12C15.75 9.93 14.07 8.25 12 8.25C9.93 8.25 8.25 9.93 8.25 12C8.25 14.07 9.93 15.75 12 15.75Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M22.43 10.03 22.43 10.03Q22.82 12 22.43 13.97Q22.35 14.36 22.01 14.56L19.27 16.12L19.26 19.2Q19.26 19.6 18.95 19.86Q17.4 21.18 15.47 21.83Q15.33 21.87 15.19 21.88Q14.96 21.88 14.76 21.77L12 20.22L9.24 21.77Q8.9 21.96 8.53 21.83Q6.6 21.18 5.05 19.87Q4.74 19.61 4.74 19.21L4.73 16.13L1.99 14.57Q1.65 14.37 1.57 13.98Q1.18 12 1.57 10.03Q1.65 9.64 1.99 9.44L4.73 7.88L4.74 4.8Q4.74 4.4 5.05 4.14Q6.6 2.82 8.53 2.17Q8.9 2.04 9.24 2.23L12 3.78L14.76 2.24Q15.1 2.05 15.47 2.17Q17.4 2.82 18.95 4.13Q19.26 4.39 19.26 4.8L19.27 7.88L22 9.44Q22.35 9.63 22.43 10.03ZM20.78 13.25Q20.97 12 20.78 10.75L18.15 9.25Q17.94 9.13 17.82 8.92Q17.76 8.81 17.65 8.64Q17.52 8.43 17.52 8.18L17.51 5.22Q16.48 4.42 15.26 3.96L12.61 5.44Q12.4 5.56 12.16 5.55H11.82Q11.59 5.56 11.38 5.44L8.73 3.96Q7.51 4.43 6.49 5.23L6.47 8.19Q6.47 8.44 6.34 8.65Q6.29 8.73 6.19 8.91Q6.18 8.93 6.17 8.93Q6.05 9.14 5.84 9.26L3.22 10.76Q3.03 12 3.22 13.25L5.85 14.75Q6.06 14.87 6.18 15.08Q6.24 15.19 6.35 15.36Q6.48 15.57 6.48 15.82L6.49 18.78Q7.52 19.58 8.74 20.04L11.39 18.56Q11.6 18.44 11.84 18.45H12.2Q12.42 18.45 12.62 18.56L15.27 20.04Q16.49 19.57 17.52 18.77L17.53 15.81Q17.53 15.56 17.67 15.35Q17.72 15.27 17.82 15.09Q17.83 15.07 17.83 15.07Q17.95 14.86 18.16 14.74L20.78 13.25ZM12 7.38Q13.91 7.38 15.27 8.73Q16.62 10.09 16.62 12Q16.62 13.92 15.27 15.27Q13.92 16.62 12 16.62Q10.08 16.62 8.73 15.27Q7.38 13.92 7.38 12Q7.38 10.08 8.73 8.73Q10.08 7.38 12 7.38ZM12 14.88Q12.87 14.88 13.48 14.61C13.95 14.34 14.34 13.95 14.61 13.48Q14.88 12.87 14.88 12Q14.88 11.13 14.61 10.52C14.34 10.05 13.95 9.66 13.48 9.39Q12.87 9.12 12 9.12Q11.13 9.12 10.52 9.39C10.05 9.66 9.66 10.05 9.39 10.52Q9.12 11.13 9.12 12Q9.12 12.87 9.39 13.48C9.66 13.95 10.05 14.34 10.52 14.61Q11.13 14.88 12 14.88Z", fill: "currentColor" }),
  Search: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M21.8 20.2 21.8 20.21C22.24 20.65 22.24 21.36 21.8 21.8C21.36 22.24 20.65 22.24 20.21 21.8L15.75 17.34C12.14 20.11 7 19.61 4 16.19C1 12.77 1.17 7.6 4.39 4.39C7.6 1.17 12.77 1 16.19 4C19.61 7 20.11 12.14 17.34 15.75ZM4.12 10.5C4.13 14.02 6.98 16.87 10.5 16.88C14.02 16.88 16.88 14.02 16.88 10.5C16.88 6.98 14.02 4.12 10.5 4.12C6.98 4.12 4.12 6.98 4.12 10.5Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M21.62 20.38Q21.88 20.64 21.88 21Q21.88 21.36 21.62 21.62Q21.36 21.88 21 21.88Q20.64 21.88 20.38 21.62L15.77 17.01Q13.22 19.08 9.92 18.86Q6.56 18.63 4.3 16.14Q2.03 13.66 2.11 10.3Q2.18 6.94 4.56 4.56Q6.94 2.18 10.3 2.11Q13.66 2.03 16.14 4.3Q18.63 6.56 18.86 9.92Q19.08 13.22 17.01 15.77ZM5.82 15.18Q7.76 17.12 10.5 17.12Q13.24 17.12 15.18 15.18Q17.12 13.24 17.12 10.5Q17.12 7.76 15.18 5.82Q13.24 3.88 10.5 3.88Q7.76 3.88 5.82 5.82Q3.88 7.76 3.88 10.5Q3.88 13.24 5.82 15.18Z", fill: "currentColor" }),
  Heart: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M22.5 9.56C22.5 16.12 12.77 21.44 12.36 21.66C12.13 21.78 11.87 21.78 11.64 21.66C11.23 21.44 1.5 16.12 1.5 9.56C1.5 6.35 4.1 3.75 7.31 3.75C9.25 3.75 10.94 4.58 12 5.99C13.06 4.58 14.75 3.75 16.69 3.75C19.9 3.75 22.5 6.35 22.5 9.56Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M16.69 3.62Q19.15 3.63 20.88 5.37Q22.62 7.1 22.62 9.56Q22.62 13.74 17.67 18.08Q15.05 20.37 12.41 21.77Q12 21.99 11.59 21.77Q8.95 20.37 6.33 18.08Q1.38 13.74 1.38 9.56Q1.38 7.1 3.12 5.37Q4.85 3.63 7.31 3.62Q10.29 3.62 12 5.78Q13.71 3.62 16.69 3.62ZM20.88 9.56Q20.87 7.83 19.65 6.6Q18.42 5.38 16.69 5.37Q13.81 5.38 12.81 7.83Q12.59 8.37 12 8.37Q11.41 8.37 11.19 7.83Q10.18 5.38 7.31 5.37Q5.58 5.38 4.35 6.6Q3.13 7.83 3.12 9.56Q3.12 14.8 12 19.99Q20.88 14.79 20.88 9.56Z", fill: "currentColor" }),
  Play: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M12 2.25C17.38 2.26 21.74 6.62 21.75 12C21.75 17.38 17.38 21.75 12 21.75C6.62 21.75 2.25 17.38 2.25 12C2.25 6.62 6.62 2.25 12 2.25ZM15.8 12.62C16 12.48 16.12 12.25 16.12 12C16.12 11.75 16 11.52 15.8 11.38L10.93 8.01C10.7 7.85 10.4 7.83 10.15 7.96C9.9 8.09 9.75 8.35 9.75 8.62V15.38C9.75 15.65 9.9 15.91 10.15 16.04C10.4 16.17 10.7 16.15 10.93 15.99Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M12 2.12Q16.09 2.13 18.98 5.02Q21.87 7.91 21.88 12Q21.88 16.09 18.98 18.98Q16.09 21.88 12 21.88Q7.91 21.88 5.02 18.98Q2.13 16.09 2.13 12Q2.12 7.91 5.02 5.02Q7.91 2.13 12 2.12ZM12 20.12H12Q15.36 20.12 17.74 17.74Q20.12 15.36 20.12 12Q20.12 8.63 17.75 6.25Q15.37 3.87 12 3.87Q8.63 3.88 6.25 6.25Q3.87 8.63 3.87 12Q3.88 15.37 6.25 17.75Q8.63 20.12 12 20.12ZM16.59 11.26Q17 11.52 17 12Q17 12.48 16.59 12.74L10.59 16.49Q10.15 16.76 9.7 16.52Q9.25 16.27 9.25 15.75V8.25Q9.25 7.73 9.7 7.48Q10.15 7.24 10.59 7.51L16.59 11.26ZM14.47 12 11 9.83V14.17L14.47 12Z", fill: "currentColor" }),
  Pause: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M12 2.25C17.38 2.26 21.74 6.62 21.75 12C21.75 17.38 17.38 21.75 12 21.75C6.62 21.75 2.25 17.38 2.25 12C2.25 6.62 6.62 2.25 12 2.25ZM10.5 15V9C10.5 8.59 10.16 8.25 9.75 8.25C9.34 8.25 9 8.59 9 9V15C9 15.41 9.34 15.75 9.75 15.75C10.16 15.75 10.5 15.41 10.5 15ZM15 15V9C15 8.59 14.66 8.25 14.25 8.25C13.84 8.25 13.5 8.59 13.5 9V15C13.5 15.41 13.84 15.75 14.25 15.75C14.66 15.75 15 15.41 15 15Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M12 2.12Q16.09 2.13 18.98 5.02Q21.87 7.91 21.88 12Q21.88 16.09 18.98 18.98Q16.09 21.88 12 21.88Q7.91 21.88 5.02 18.98Q2.13 16.09 2.13 12Q2.12 7.91 5.02 5.02Q7.91 2.13 12 2.12ZM12 20.12H12Q15.36 20.12 17.74 17.74Q20.12 15.36 20.12 12Q20.12 8.63 17.75 6.25Q15.37 3.87 12 3.87Q8.63 3.88 6.25 6.25Q3.87 8.63 3.87 12Q3.88 15.37 6.25 17.75Q8.63 20.12 12 20.12ZM10.62 9V15Q10.62 15.88 9.75 15.88Q8.88 15.88 8.88 15V9Q8.88 8.12 9.75 8.12Q10.62 8.12 10.62 9ZM15.12 9V15Q15.12 15.88 14.25 15.88Q13.38 15.88 13.38 15V9Q13.38 8.12 14.25 8.12Q15.12 8.12 15.12 9Z", fill: "currentColor" }),
  Sun: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M12 6C15.31 6 18 8.69 18 12C18 15.31 15.31 18 12 18C8.69 18 6 15.31 6 12C6 8.69 8.69 6 12 6ZM4.5 12C4.5 12.41 4.16 12.75 3.75 12.75H1.5C1.09 12.75 0.75 12.41 0.75 12C0.75 11.59 1.09 11.25 1.5 11.25H3.75C4.16 11.25 4.5 11.59 4.5 12ZM11.25 3.75V1.5C11.25 1.09 11.59 0.75 12 0.75C12.41 0.75 12.75 1.09 12.75 1.5V3.75C12.75 4.16 12.41 4.5 12 4.5C11.59 4.5 11.25 4.16 11.25 3.75ZM12 19.5C12.41 19.5 12.75 19.84 12.75 20.25V22.5C12.75 22.91 12.41 23.25 12 23.25C11.59 23.25 11.25 22.91 11.25 22.5V20.25C11.25 19.84 11.59 19.5 12 19.5ZM22.5 11.25C22.91 11.25 23.25 11.59 23.25 12C23.25 12.41 22.91 12.75 22.5 12.75H20.25C19.84 12.75 19.5 12.41 19.5 12C19.5 11.59 19.84 11.25 20.25 11.25ZM5.47 6.53 3.97 5.03C3.68 4.74 3.68 4.26 3.97 3.97C4.26 3.68 4.74 3.68 5.03 3.97L6.53 5.47C6.82 5.76 6.82 6.24 6.53 6.53C6.24 6.82 5.76 6.82 5.47 6.53ZM5.47 17.47C5.76 17.18 6.24 17.18 6.53 17.47C6.82 17.76 6.82 18.24 6.53 18.53L5.03 20.03C4.74 20.32 4.26 20.32 3.97 20.03C3.68 19.74 3.68 19.26 3.97 18.97ZM18.53 17.47 20.03 18.97C20.32 19.26 20.32 19.74 20.03 20.03C19.74 20.32 19.26 20.32 18.97 20.03L17.47 18.53C17.18 18.24 17.18 17.76 17.47 17.47C17.76 17.18 18.24 17.18 18.53 17.47ZM18 6.75C17.7 6.75 17.42 6.57 17.31 6.29C17.19 6.01 17.25 5.68 17.47 5.47L18.97 3.97C19.26 3.68 19.74 3.68 20.03 3.97C20.32 4.26 20.32 4.74 20.03 5.03L18.53 6.53C18.39 6.67 18.2 6.75 18 6.75Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M18.12 12Q18.12 14.54 16.33 16.33Q14.54 18.12 12 18.12Q9.46 18.12 7.67 16.33Q5.88 14.54 5.88 12Q5.88 9.46 7.67 7.67Q9.46 5.88 12 5.88Q14.54 5.88 16.33 7.67Q18.12 9.46 18.12 12ZM16.38 12Q16.37 10.19 15.09 8.91Q13.81 7.62 12 7.62Q10.19 7.62 8.91 8.91Q7.62 10.19 7.62 12Q7.62 13.81 8.91 15.09Q10.19 16.38 12 16.38Q13.81 16.37 15.09 15.09Q16.37 13.81 16.38 12ZM22.5 11.12Q23.38 11.12 23.38 12Q23.38 12.88 22.5 12.88H20.25Q19.38 12.88 19.38 12Q19.38 11.12 20.25 11.12ZM4.62 12Q4.62 12.88 3.75 12.88H1.5Q0.62 12.88 0.62 12Q0.62 11.12 1.5 11.12H3.75Q4.62 11.12 4.62 12ZM12 19.38Q12.88 19.38 12.88 20.25V22.5Q12.88 23.38 12 23.38Q11.12 23.38 11.12 22.5V20.25Q11.12 19.38 12 19.38ZM11.12 3.75V1.5Q11.12 0.62 12 0.62Q12.88 0.62 12.88 1.5V3.75Q12.88 4.62 12 4.62Q11.12 4.62 11.12 3.75ZM5.38 6.62 3.88 5.12Q3.26 4.5 3.88 3.88Q4.5 3.26 5.12 3.88L6.62 5.38Q7.24 6 6.62 6.62Q6 7.24 5.38 6.62ZM18 6.88H18Q17.41 6.88 17.19 6.33Q16.97 5.79 17.38 5.38L18.88 3.88Q19.14 3.62 19.5 3.62Q19.86 3.62 20.12 3.88Q20.38 4.14 20.38 4.5Q20.38 4.86 20.12 5.12L18.62 6.62Q18.36 6.88 18 6.88ZM5.38 17.38Q5.64 17.12 6 17.12Q6.36 17.12 6.62 17.38Q6.88 17.64 6.88 18Q6.88 18.36 6.62 18.62L5.12 20.12Q4.86 20.38 4.5 20.38Q4.14 20.38 3.88 20.12Q3.62 19.86 3.62 19.5Q3.62 19.14 3.88 18.88ZM18.62 17.38 20.12 18.88Q20.38 19.14 20.38 19.5Q20.38 19.86 20.12 20.12Q19.86 20.38 19.5 20.38Q19.14 20.38 18.88 20.12L17.38 18.62Q17.12 18.36 17.12 18Q17.12 17.64 17.38 17.38Q17.64 17.12 18 17.12Q18.36 17.12 18.62 17.38Z", fill: "currentColor" }),
  Photo: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M20.25 3.75C21.08 3.75 21.75 4.42 21.75 5.25V18.75C21.75 19.58 21.08 20.25 20.25 20.25H3.75C2.92 20.25 2.25 19.58 2.25 18.75V5.25C2.25 4.42 2.92 3.75 3.75 3.75ZM20.25 18.75V15.94L17.28 12.97C16.99 12.68 16.51 12.68 16.22 12.97L14.87 14.31L16.53 15.97C16.82 16.26 16.82 16.74 16.53 17.03C16.24 17.32 15.76 17.32 15.47 17.03L9.16 10.72C9.01 10.58 8.82 10.5 8.62 10.5C8.43 10.5 8.24 10.58 8.09 10.72L3.75 15.06V18.75ZM14.62 8.25C14 8.25 13.5 8.75 13.5 9.38C13.5 10 14 10.5 14.62 10.5C15.25 10.5 15.75 10 15.75 9.38C15.75 8.75 15.25 8.25 14.62 8.25Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M20.25 3.62Q21.88 3.62 21.88 5.25V18.75Q21.88 20.38 20.25 20.38H3.75Q3.08 20.38 2.6 19.9Q2.12 19.42 2.13 18.75L2.12 5.25Q2.12 3.62 3.75 3.62ZM20.12 14.58V5.38H3.88V13.7L7.48 10.1Q8.62 8.95 9.77 10.1L13.81 14.14L15.6 12.35Q16.07 11.88 16.75 11.88Q17.42 11.88 17.89 12.35L20.12 14.58ZM3.88 16.18V18.62H15.82L8.62 11.43L3.88 16.18ZM20.12 18.62V17.06L16.75 13.68L15.05 15.38L18.3 18.62H20.12ZM13.38 9.38Q13.38 8.12 14.62 8.12Q15.88 8.12 15.88 9.38Q15.88 10.62 14.62 10.62Q13.38 10.62 13.38 9.38Z", fill: "currentColor" }),
  Lock: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M19.5 7.5C20.33 7.5 21 8.17 21 9V19.5C21 20.33 20.33 21 19.5 21H4.5C3.67 21 3 20.33 3 19.5V9C3 8.17 3.67 7.5 4.5 7.5H7.5V5.25C7.5 2.76 9.51 0.75 12 0.75C14.49 0.75 16.5 2.76 16.5 5.25V7.5ZM15 7.5V5.25C15 3.59 13.66 2.25 12 2.25C10.34 2.25 9 3.59 9 5.25V7.5ZM12 15.38C12.62 15.38 13.12 14.87 13.12 14.25C13.12 13.63 12.62 13.12 12 13.12C11.38 13.12 10.88 13.63 10.88 14.25C10.88 14.87 11.38 15.38 12 15.38Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M19.5 7.38Q21.12 7.38 21.12 9V19.5Q21.12 21.12 19.5 21.12H4.5Q3.83 21.12 3.35 20.65Q2.88 20.17 2.88 19.5L2.88 9Q2.88 7.38 4.5 7.38H7.38V5.25Q7.38 3.33 8.73 1.98Q10.08 0.62 12 0.62Q13.92 0.62 15.27 1.98Q16.62 3.33 16.62 5.25V7.38ZM4.62 9.12V19.38H19.38V9.12H4.62ZM9.12 5.25V7.38H14.88V5.25Q14.88 4.38 14.61 3.77C14.34 3.3 13.95 2.91 13.48 2.64Q12.87 2.38 12 2.38Q11.13 2.38 10.52 2.64C10.05 2.91 9.66 3.3 9.39 3.77Q9.12 4.38 9.12 5.25ZM13.25 14.25Q13.25 15.5 12 15.5Q10.75 15.5 10.75 14.25Q10.75 13 12 13Q13.25 13 13.25 14.25Z", fill: "currentColor" }),
  Vlc: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M21.75 19.5C22.16 19.5 22.5 19.84 22.5 20.25C22.5 20.66 22.16 21 21.75 21H2.25C1.84 21 1.5 20.66 1.5 20.25C1.5 19.84 1.84 19.5 2.25 19.5H3.97L9.62 3.26C9.83 2.65 10.4 2.25 11.03 2.25H12.97C13.61 2.25 14.17 2.65 14.38 3.26L20.03 19.5ZM8.95 9.75 7.38 14.25H16.62L15.05 9.75Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M21.75 19.38Q22.62 19.38 22.62 20.25Q22.62 21.12 21.75 21.12H2.25Q1.89 21.12 1.63 20.87Q1.38 20.61 1.38 20.25Q1.38 19.81 1.59 19.59Q1.81 19.38 2.25 19.38H3.88L9.5 3.22Q9.88 2.13 11.03 2.12H12.97Q14.12 2.13 14.5 3.22L20.12 19.38ZM6.95 15.88 5.73 19.38H18.27L17.05 15.88H6.95ZM9.04 9.88 7.56 14.12H16.44L14.96 9.88H9.04ZM11.12 3.88 9.64 8.12H14.36L12.88 3.88H11.12Z", fill: "currentColor" }),
  Flag: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M21.75 5.25V16.5C21.75 16.72 21.65 16.92 21.49 17.06C20.06 18.3 18.69 18.75 17.38 18.75C15.61 18.75 13.95 17.93 12.41 17.17C9.93 15.94 7.76 14.87 5.25 16.85V21C5.25 21.41 4.91 21.75 4.5 21.75C4.09 21.75 3.75 21.41 3.75 21V5.25C3.75 5.03 3.85 4.83 4.01 4.69C7.38 1.76 10.41 3.26 13.08 4.58C15.66 5.86 17.89 6.96 20.51 4.69C20.73 4.5 21.04 4.45 21.31 4.57C21.58 4.69 21.75 4.96 21.75 5.25Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M3.93 4.59Q5.05 3.62 6.41 3.27C7.81 2.82 9.14 2.99 10.4 3.41Q11.7 3.76 13.14 4.47Q17.86 6.81 20.43 4.59Q20.85 4.22 21.36 4.45Q21.88 4.69 21.88 5.25V16.5Q21.88 16.9 21.58 17.16Q19.59 18.88 17.39 18.88Q15.58 18.88 12.37 17.29L12.36 17.29Q7.82 15.04 5.38 16.91V21Q5.38 21.88 4.5 21.88Q3.62 21.88 3.62 21V5.25Q3.63 4.85 3.93 4.59ZM20.12 16.09V6.92Q18.9 7.56 17.33 7.5C16.82 7.5 16.31 7.43 15.82 7.31Q14.24 6.96 12.37 6.04L12.36 6.04Q7.82 3.79 5.38 5.67V14.83Q6.6 14.19 8.17 14.25C8.68 14.25 9.19 14.33 9.69 14.45Q11.26 14.79 13.13 15.71L13.14 15.72L13.14 15.72L13.14 15.72Q17.68 17.96 20.12 16.09ZM18.75 5.76Q17.29 6.14 15.42 5.63C16.53 6.02 17.62 6.16 18.75 5.76ZM18.44 17.1Q17.15 17.35 15.54 16.92C16.5 17.24 17.46 17.37 18.44 17.1ZM7.06 4.65Q8.35 4.41 9.96 4.84C9 4.51 8.04 4.38 7.06 4.65ZM7.06 15.9Q8.35 15.65 9.96 16.09C9 15.76 8.04 15.63 7.06 15.9Z", fill: "currentColor" }),
  Ball: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M5.96 19.65C5.88 19.58 5.83 19.48 5.82 19.37C5.82 19.26 5.86 19.16 5.94 19.08C7.71 17.42 8.79 15.16 8.97 12.75H11.25V21.31C11.26 21.41 11.21 21.52 11.13 21.59C11.05 21.66 10.94 21.69 10.84 21.68C9.06 21.47 7.37 20.77 5.96 19.65ZM5.96 4.35C7.37 3.23 9.06 2.53 10.84 2.32C10.94 2.31 11.05 2.34 11.13 2.41C11.21 2.48 11.26 2.59 11.25 2.69V11.25H8.97C8.79 8.84 7.71 6.58 5.94 4.92C5.86 4.84 5.82 4.74 5.82 4.63C5.83 4.52 5.88 4.42 5.96 4.35ZM15.03 12.75C15.22 15.17 16.3 17.43 18.06 19.09C18.14 19.16 18.19 19.27 18.18 19.37C18.18 19.48 18.13 19.58 18.04 19.65C16.64 20.77 14.95 21.47 13.17 21.68C13.06 21.69 12.95 21.66 12.87 21.59C12.79 21.52 12.75 21.41 12.75 21.31V12.75ZM18.04 4.35C18.12 4.42 18.17 4.52 18.18 4.63C18.18 4.74 18.13 4.84 18.05 4.92C16.29 6.58 15.21 8.84 15.02 11.25H12.75V2.69C12.74 2.59 12.79 2.48 12.87 2.41C12.95 2.34 13.06 2.31 13.16 2.32C14.94 2.53 16.63 3.23 18.04 4.35ZM4.31 6.01C4.38 5.92 4.47 5.87 4.58 5.86C4.68 5.85 4.79 5.89 4.86 5.96C6.35 7.34 7.28 9.23 7.47 11.25H2.69C2.58 11.25 2.48 11.21 2.41 11.13C2.34 11.04 2.3 10.94 2.32 10.83C2.53 9.07 3.22 7.4 4.31 6.01ZM19.69 17.99C19.62 18.08 19.53 18.13 19.42 18.14C19.32 18.15 19.21 18.11 19.14 18.04C17.65 16.66 16.72 14.77 16.53 12.75H21.31C21.42 12.75 21.52 12.79 21.59 12.87C21.66 12.96 21.7 13.06 21.68 13.17C21.47 14.93 20.78 16.6 19.69 17.99ZM21.68 10.83C21.69 10.94 21.66 11.04 21.59 11.12C21.52 11.2 21.41 11.25 21.31 11.25H16.53C16.72 9.23 17.65 7.34 19.14 5.96C19.22 5.89 19.32 5.86 19.42 5.86C19.53 5.87 19.62 5.92 19.69 6.01C20.78 7.4 21.47 9.07 21.68 10.83ZM2.32 13.17C2.31 13.06 2.34 12.96 2.41 12.88C2.48 12.8 2.59 12.75 2.69 12.75H7.47C7.28 14.77 6.35 16.66 4.86 18.04C4.78 18.11 4.68 18.14 4.58 18.14C4.47 18.13 4.38 18.08 4.31 17.99C3.22 16.6 2.53 14.93 2.32 13.17Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M12 2.12Q16.09 2.13 18.98 5.02Q21.87 7.91 21.88 12Q21.88 16.09 18.98 18.98Q16.09 21.88 12 21.88Q7.91 21.88 5.02 18.98Q2.13 16.09 2.13 12Q2.12 7.91 5.02 5.02Q7.91 2.13 12 2.12ZM17.14 18.29Q15.17 15.93 14.91 12.88H12.88V20.08Q15.27 19.82 17.14 18.29ZM9.09 12.88Q8.83 15.93 6.86 18.29Q8.73 19.82 11.12 20.08V12.88H9.09ZM14.91 11.12Q15.17 8.07 17.14 5.71Q15.27 4.18 12.88 3.92V11.12H14.91ZM11.12 11.12V3.92Q8.73 4.18 6.86 5.71Q8.83 8.07 9.09 11.12H11.12ZM7.33 11.12Q7.08 8.8 5.63 6.96Q4.17 8.8 3.92 11.12H7.33ZM7.33 12.88H3.92Q4.17 15.2 5.63 17.04Q7.08 15.2 7.33 12.88ZM18.37 6.96Q16.92 8.8 16.67 11.12H20.08Q19.83 8.8 18.37 6.96ZM16.67 12.88Q16.92 15.2 18.37 17.04Q19.83 15.2 20.08 12.88H16.67Z", fill: "currentColor" }),
  Bulb: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M20.25 9.75C20.26 12.28 19.09 14.68 17.1 16.24C16.72 16.52 16.5 16.97 16.5 17.44V18C16.5 18.83 15.83 19.5 15 19.5H9C8.17 19.5 7.5 18.83 7.5 18V17.44C7.5 16.97 7.28 16.53 6.92 16.25C4.92 14.7 3.76 12.32 3.75 9.8C3.73 5.33 7.34 1.61 11.8 1.5C14.02 1.45 16.17 2.29 17.76 3.84C19.35 5.4 20.25 7.53 20.25 9.75ZM16.5 21.75C16.5 22.16 16.16 22.5 15.75 22.5H8.25C7.84 22.5 7.5 22.16 7.5 21.75C7.5 21.34 7.84 21 8.25 21H15.75C16.16 21 16.5 21.34 16.5 21.75ZM17.24 8.87C16.84 6.65 15.1 4.91 12.87 4.51C12.47 4.44 12.08 4.72 12.01 5.13C11.94 5.53 12.22 5.92 12.63 5.99C14.18 6.25 15.5 7.57 15.76 9.13C15.82 9.49 16.13 9.75 16.5 9.75C16.54 9.75 16.58 9.75 16.63 9.74C17.03 9.67 17.31 9.28 17.24 8.87Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M20.38 9.75V9.75Q20.39 13.83 17.17 16.34Q16.63 16.75 16.62 17.44L16.62 18Q16.62 19.62 15 19.62H9Q7.38 19.62 7.38 18V17.44Q7.37 16.76 6.84 16.35Q3.64 13.86 3.63 9.8Q3.61 6.39 6 3.93Q8.4 1.46 11.8 1.38Q15.33 1.29 17.85 3.76Q20.38 6.22 20.38 9.75ZM18.62 9.75Q18.63 6.96 16.63 5.01Q14.63 3.06 11.84 3.12Q9.15 3.19 7.25 5.14Q5.36 7.09 5.37 9.79Q5.39 13 7.92 14.97Q9.13 15.91 9.12 17.44V17.88H14.88V17.44Q14.88 15.9 16.09 14.96Q18.63 12.98 18.62 9.75ZM16.62 21.75Q16.62 22.62 15.75 22.62H8.25Q7.38 22.62 7.38 21.75Q7.38 20.88 8.25 20.88H15.75Q16.62 20.88 16.62 21.75ZM17.36 8.85Q17.51 9.72 16.65 9.86Q16.57 9.87 16.5 9.87Q15.76 9.88 15.64 9.15Q15.2 6.55 12.6 6.11Q12.25 6.05 12.04 5.76Q11.83 5.46 11.89 5.1Q12.03 4.24 12.9 4.39Q16.68 5.06 17.36 8.85Z", fill: "currentColor" }),
  Terminal: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M20.25 3.75C21.08 3.75 21.75 4.42 21.75 5.25V18.75C21.75 19.58 21.08 20.25 20.25 20.25H3.75C2.92 20.25 2.25 19.58 2.25 18.75V5.25C2.25 4.42 2.92 3.75 3.75 3.75ZM11.72 12.59C11.9 12.44 12 12.23 12 12C12 11.77 11.9 11.56 11.72 11.41L7.97 8.41C7.65 8.16 7.17 8.21 6.91 8.53C6.66 8.85 6.71 9.33 7.03 9.59L10.05 12L7.03 14.41C6.71 14.67 6.66 15.15 6.91 15.47C7.17 15.79 7.65 15.84 7.97 15.59ZM16.5 15.75C16.91 15.75 17.25 15.41 17.25 15C17.25 14.59 16.91 14.25 16.5 14.25H12.75C12.34 14.25 12 14.59 12 15C12 15.41 12.34 15.75 12.75 15.75Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M21.88 5.25V18.75Q21.88 20.38 20.25 20.38H3.75Q3.08 20.38 2.6 19.9Q2.12 19.42 2.13 18.75L2.12 5.25Q2.12 3.62 3.75 3.62H20.25Q21.88 3.62 21.88 5.25ZM20.12 5.38H3.88V18.62H20.12V5.38ZM12.12 12V12Q12.13 12.42 11.8 12.68L8.05 15.68Q7.36 16.23 6.82 15.55Q6.27 14.86 6.95 14.32L9.85 12L6.95 9.68Q6.61 9.41 6.58 9.1Q6.54 8.79 6.82 8.45Q7.04 8.17 7.4 8.13Q7.76 8.09 8.05 8.32L11.8 11.32Q12.13 11.58 12.12 12ZM16.5 14.12Q17.38 14.12 17.38 15Q17.38 15.88 16.5 15.88H12.75Q11.88 15.88 11.88 15Q11.88 14.12 12.75 14.12Z", fill: "currentColor" }),
  Pencil: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M21.31 6.88C21.9 7.46 21.9 8.41 21.31 9L9.75 20.56C9.47 20.84 9.09 21 8.69 21H4.5C3.67 21 3 20.33 3 19.5V15.31C3 14.91 3.16 14.53 3.44 14.25L15 2.69C15.59 2.1 16.54 2.1 17.12 2.69ZM18 10.19 20.25 7.94 16.06 3.75 13.81 6Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M21.4 6.79Q21.87 7.27 21.87 7.94Q21.87 8.61 21.4 9.09L9.84 20.65Q9.36 21.13 8.69 21.12H4.5Q3.83 21.12 3.35 20.65Q2.88 20.17 2.88 19.5L2.88 15.31Q2.87 14.64 3.35 14.16L14.91 2.6Q15.39 2.12 16.06 2.12Q16.73 2.12 17.21 2.6ZM8.64 19.38 16.76 11.25 12.75 7.24 4.62 15.36V19.38H8.64ZM13.99 6 18 10.01 20.07 7.94 16.06 3.93 13.99 6Z", fill: "currentColor" }),
  Info: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M12 2.25C17.38 2.26 21.74 6.62 21.75 12C21.75 17.38 17.38 21.75 12 21.75C6.62 21.75 2.25 17.38 2.25 12C2.25 6.62 6.62 2.25 12 2.25ZM12.75 17.25C13.16 17.25 13.5 16.91 13.5 16.5C13.5 16.09 13.16 15.75 12.75 15.75V12C12.75 11.17 12.08 10.5 11.25 10.5C10.84 10.5 10.5 10.84 10.5 11.25C10.5 11.66 10.84 12 11.25 12V15.75C11.25 16.58 11.92 17.25 12.75 17.25ZM11.62 6.75C11 6.75 10.5 7.25 10.5 7.88C10.5 8.5 11 9 11.62 9C12.25 9 12.75 8.5 12.75 7.88C12.75 7.25 12.25 6.75 11.62 6.75Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M12 2.12Q16.09 2.13 18.98 5.02Q21.87 7.91 21.88 12Q21.88 16.09 18.98 18.98Q16.09 21.88 12 21.88Q7.91 21.88 5.02 18.98Q2.13 16.09 2.13 12Q2.12 7.91 5.02 5.02Q7.91 2.13 12 2.12ZM12 20.12H12Q15.36 20.12 17.74 17.74Q20.12 15.36 20.12 12Q20.12 8.63 17.75 6.25Q15.37 3.87 12 3.87Q8.63 3.88 6.25 6.25Q3.87 8.63 3.87 12Q3.88 15.37 6.25 17.75Q8.63 20.12 12 20.12ZM13.62 16.5Q13.62 17.38 12.75 17.38Q11.12 17.38 11.12 15.75V12.12Q10.38 12.06 10.38 11.25Q10.38 10.38 11.25 10.38Q12.88 10.38 12.88 12V15.63Q13.62 15.69 13.62 16.5ZM10.38 7.88Q10.38 7.36 10.74 6.99Q11.11 6.62 11.62 6.63Q12.25 6.62 12.56 6.94Q12.88 7.25 12.88 7.88Q12.88 9.12 11.62 9.12Q10.38 9.12 10.38 7.88Z", fill: "currentColor" }),
  Shield: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M21 5.25V10.5C21 15.44 18.61 18.44 16.6 20.08C14.44 21.85 12.29 22.45 12.19 22.47C12.07 22.51 11.93 22.51 11.8 22.47C11.71 22.45 9.56 21.85 7.39 20.08C5.39 18.44 3 15.44 3 10.5V5.25C3 4.42 3.67 3.75 4.5 3.75H19.5C20.33 3.75 21 4.42 21 5.25Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M19.5 3.62Q21.12 3.62 21.12 5.25V10.5Q21.12 16.53 16.69 20.18Q14.42 22.02 12.23 22.59Q12 22.66 11.77 22.59Q9.58 22.02 7.32 20.18Q2.88 16.54 2.88 10.5V5.25Q2.88 3.62 4.5 3.62ZM19.38 10.5V5.38H4.62V10.5Q4.62 15.71 8.43 18.82Q10.04 20.14 12 20.83Q13.99 20.13 15.61 18.79Q19.38 15.68 19.38 10.5Z", fill: "currentColor" }),
  ShieldLock: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M21 5.25V10.5C21 15.44 18.61 18.44 16.6 20.08C14.44 21.85 12.29 22.45 12.19 22.47C12.07 22.51 11.93 22.51 11.8 22.47C11.71 22.45 9.56 21.85 7.39 20.08C5.39 18.44 3 15.44 3 10.5V5.25C3 4.42 3.67 3.75 4.5 3.75H19.5C20.33 3.75 21 4.42 21 5.25ZM15.2 9.68H13.92V8.72C13.92 7.66 13.06 6.8 12 6.8C10.94 6.8 10.08 7.66 10.08 8.72V9.68H8.8C8.45 9.68 8.16 9.97 8.16 10.32V14.8C8.16 15.15 8.45 15.44 8.8 15.44H15.2C15.55 15.44 15.84 15.15 15.84 14.8V10.32C15.84 9.97 15.55 9.68 15.2 9.68ZM10.72 8.72C10.72 8.01 11.29 7.44 12 7.44C12.71 7.44 13.28 8.01 13.28 8.72V9.68H10.72Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M19.5 3.62Q21.12 3.62 21.12 5.25V10.5Q21.12 16.53 16.69 20.18Q14.42 22.02 12.23 22.59Q12 22.66 11.77 22.59Q9.58 22.02 7.32 20.18Q2.88 16.54 2.88 10.5V5.25Q2.88 3.62 4.5 3.62ZM19.38 10.5V5.38H4.62V10.5Q4.62 15.71 8.43 18.82Q10.04 20.14 12 20.83Q13.99 20.13 15.61 18.79Q19.38 15.68 19.38 10.5ZM15.2 9.52C15.64 9.52 16 9.88 16 10.32V14.8C16 15.24 15.64 15.6 15.2 15.6H8.8C8.36 15.6 8 15.24 8 14.8V10.32C8 9.88 8.36 9.52 8.8 9.52H9.92V8.72C9.92 7.57 10.85 6.64 12 6.64C13.15 6.64 14.08 7.57 14.08 8.72V9.52ZM15.04 14.64V10.48H8.96V14.64ZM10.88 8.72V9.52H13.12V8.72C13.12 8.1 12.62 7.6 12 7.6C11.38 7.6 10.88 8.1 10.88 8.72Z", fill: "currentColor" }),
  ShieldUser: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M21 5.25V10.5C21 15.44 18.61 18.44 16.6 20.08C14.44 21.85 12.29 22.45 12.19 22.47C12.07 22.51 11.93 22.51 11.8 22.47C11.71 22.45 9.56 21.85 7.39 20.08C5.39 18.44 3 15.44 3 10.5V5.25C3 4.42 3.67 3.75 4.5 3.75H19.5C20.33 3.75 21 4.42 21 5.25ZM16.12 15.28C16.17 15.18 16.17 15.06 16.12 14.96C15.51 13.91 14.57 13.15 13.47 12.79C14.59 12.13 15.12 10.8 14.78 9.55C14.43 8.31 13.3 7.44 12 7.44C10.7 7.44 9.57 8.31 9.22 9.55C8.88 10.8 9.41 12.13 10.53 12.79C9.43 13.15 8.49 13.91 7.88 14.96C7.83 15.06 7.83 15.18 7.88 15.28C7.94 15.38 8.05 15.44 8.16 15.44H15.84C15.95 15.44 16.06 15.38 16.12 15.28Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M19.5 3.62Q21.12 3.62 21.12 5.25V10.5Q21.12 16.53 16.69 20.18Q14.42 22.02 12.23 22.59Q12 22.66 11.77 22.59Q9.58 22.02 7.32 20.18Q2.88 16.54 2.88 10.5V5.25Q2.88 3.62 4.5 3.62ZM19.38 10.5V5.38H4.62V10.5Q4.62 15.71 8.43 18.82Q10.04 20.14 12 20.83Q13.99 20.13 15.61 18.79Q19.38 15.68 19.38 10.5ZM16.26 14.88C16.38 15.11 16.3 15.39 16.07 15.52C15.85 15.65 15.56 15.58 15.42 15.36C14.7 14.11 13.42 13.36 12 13.36C10.58 13.36 9.3 14.11 8.58 15.36C8.49 15.51 8.33 15.61 8.16 15.61C7.98 15.62 7.82 15.52 7.73 15.37C7.65 15.22 7.65 15.03 7.74 14.88C8.29 13.92 9.15 13.17 10.18 12.75C9.13 11.97 8.7 10.6 9.12 9.36C9.53 8.12 10.69 7.28 12 7.28C13.31 7.28 14.47 8.12 14.88 9.36C15.3 10.6 14.87 11.97 13.82 12.75C14.85 13.17 15.71 13.92 16.26 14.88ZM9.92 10.32C9.92 11.47 10.85 12.4 12 12.4C13.15 12.4 14.08 11.47 14.08 10.32C14.08 9.17 13.15 8.24 12 8.24C10.85 8.24 9.92 9.17 9.92 10.32Z", fill: "currentColor" }),
  Cup: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M19.5 7.5C21.57 7.5 23.25 9.18 23.25 11.25V12C23.25 13.98 21.71 15.62 19.73 15.74C19.22 17.19 18.35 18.48 17.2 19.5H19.5C19.91 19.5 20.25 19.84 20.25 20.25C20.25 20.66 19.91 21 19.5 21H3C2.59 21 2.25 20.66 2.25 20.25C2.25 19.84 2.59 19.5 3 19.5H5.3C3.37 17.79 2.25 15.33 2.25 12.75V8.25C2.25 7.84 2.59 7.5 3 7.5ZM7.5 5.25V2.25C7.5 1.84 7.84 1.5 8.25 1.5C8.66 1.5 9 1.84 9 2.25V5.25C9 5.66 8.66 6 8.25 6C7.84 6 7.5 5.66 7.5 5.25ZM10.5 5.25V2.25C10.5 1.84 10.84 1.5 11.25 1.5C11.66 1.5 12 1.84 12 2.25V5.25C12 5.66 11.66 6 11.25 6C10.84 6 10.5 5.66 10.5 5.25ZM13.5 5.25V2.25C13.5 1.84 13.84 1.5 14.25 1.5C14.66 1.5 15 1.84 15 2.25V5.25C15 5.66 14.66 6 14.25 6C13.84 6 13.5 5.66 13.5 5.25ZM21.75 12V11.25C21.75 10.3 21.15 9.45 20.25 9.13V12.75C20.25 13.22 20.21 13.69 20.14 14.16C21.09 13.87 21.75 13 21.75 12Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M23.38 11.25V12Q23.37 15.6 19.82 15.86Q19.09 17.89 17.52 19.38H19.5Q20.38 19.38 20.38 20.25Q20.38 21.12 19.5 21.12H3Q2.12 21.12 2.12 20.25Q2.12 19.38 3 19.38H4.98Q2.13 16.7 2.13 12.75L2.12 8.25Q2.12 7.38 3 7.37L19.5 7.38Q23.38 7.38 23.38 11.25ZM3.88 9.12V12.75Q3.88 17.35 8.01 19.38H14.49Q18.62 17.35 18.62 12.75V9.12H3.88ZM7.38 5.25V2.25Q7.38 1.89 7.63 1.63Q7.89 1.38 8.25 1.38Q8.69 1.38 8.91 1.59Q9.12 1.81 9.12 2.25V5.25Q9.12 6.12 8.25 6.12Q7.38 6.12 7.38 5.25ZM11.25 6.12Q10.38 6.12 10.38 5.25V2.25Q10.38 1.89 10.63 1.63Q10.89 1.38 11.25 1.38Q11.69 1.38 11.91 1.59Q12.12 1.81 12.12 2.25V5.25Q12.12 6.12 11.25 6.12ZM14.25 6.12Q13.38 6.12 13.38 5.25V2.25Q13.38 1.89 13.63 1.63Q13.89 1.38 14.25 1.38Q14.69 1.38 14.91 1.59Q15.12 1.81 15.12 2.25V5.25Q15.12 6.12 14.25 6.12ZM21.62 11.25Q21.62 9.84 20.38 9.31V12.75Q20.37 13.37 20.29 13.97Q21.62 13.49 21.62 12V11.25ZM21.09 7.85C21.88 8.23 22.52 8.87 22.9 9.66Q22.44 8.31 21.09 7.85ZM21.42 15.22Q22.42 14.75 22.84 13.71C22.51 14.34 22.02 14.86 21.42 15.22Z", fill: "currentColor" }),
  Pin: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M22.06 9.75 17.05 14.78C17.48 15.97 17.65 17.96 15.81 20.4C15.55 20.75 15.15 20.97 14.72 21H14.61C14.21 21 13.83 20.84 13.55 20.56L9.03 16.03L5.03 20.03C4.74 20.32 4.26 20.32 3.97 20.03C3.68 19.74 3.68 19.26 3.97 18.97L7.97 14.97L3.44 10.44C3.14 10.14 2.98 9.73 3 9.3C3.03 8.88 3.23 8.48 3.56 8.22C5.95 6.29 8.23 6.67 9.23 6.98L14.25 1.94C14.84 1.35 15.79 1.35 16.37 1.94L22.06 7.63C22.65 8.21 22.65 9.16 22.06 9.75Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M22.15 7.54Q22.63 8.02 22.63 8.69Q22.63 9.36 22.15 9.84L17.19 14.81Q18.13 17.54 15.91 20.48Q15.47 21.07 14.73 21.12Q14.73 21.12 14.72 21.12H14.62Q13.94 21.12 13.47 20.65L9.03 16.21L5.12 20.12Q4.86 20.38 4.5 20.38Q4.14 20.38 3.88 20.12Q3.62 19.86 3.62 19.5Q3.62 19.14 3.88 18.88L7.79 14.97L3.35 10.53Q2.84 10.02 2.88 9.3Q2.92 8.57 3.48 8.12Q6.18 5.94 9.19 6.84L14.16 1.85Q14.64 1.38 15.31 1.38Q15.98 1.38 16.46 1.85ZM20.82 8.69 15.31 3.18 10.03 8.48Q9.59 8.92 9.02 8.64Q8.32 8.34 7.55 8.35Q6.04 8.35 4.69 9.39L14.6 19.31Q16.34 16.92 15.38 15Q15.1 14.43 15.54 13.99L20.82 8.69Z", fill: "currentColor" }),
  VolumeHigh: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M15 3.02V20.97C15 21.24 14.87 21.5 14.63 21.64C14.37 21.8 14.03 21.78 13.79 21.59L7.64 16.81C7.55 16.74 7.5 16.63 7.5 16.51V7.49C7.5 7.37 7.55 7.26 7.65 7.19L13.79 2.41C14.07 2.19 14.46 2.2 14.73 2.42C14.9 2.57 15 2.79 15 3.02ZM5.62 7.5C5.83 7.5 6 7.67 6 7.88V16.12C6 16.33 5.83 16.5 5.62 16.5H3C2.17 16.5 1.5 15.83 1.5 15V9C1.5 8.17 2.17 7.5 3 7.5ZM21.34 7C23.89 9.85 23.89 14.15 21.34 17C21.17 17.21 20.89 17.31 20.62 17.25C20.35 17.2 20.14 17.01 20.05 16.74C19.97 16.48 20.04 16.2 20.23 16C22.26 13.72 22.26 10.28 20.23 8C20.04 7.8 19.97 7.52 20.05 7.26C20.14 6.99 20.35 6.8 20.62 6.75C20.89 6.69 21.17 6.79 21.34 7ZM17.51 9.45H17.51C17.66 9.32 17.85 9.25 18.05 9.27C18.25 9.28 18.44 9.37 18.57 9.52C19.82 10.94 19.82 13.06 18.57 14.48C18.39 14.68 18.12 14.78 17.85 14.73C17.59 14.68 17.37 14.48 17.28 14.23C17.2 13.97 17.26 13.69 17.44 13.49C18.19 12.64 18.19 11.36 17.44 10.51C17.31 10.36 17.24 10.17 17.26 9.97C17.27 9.77 17.36 9.59 17.51 9.45Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M14.63 2.21Q15.13 2.45 15.12 3V21Q15.12 21.55 14.63 21.79Q14.14 22.03 13.71 21.69L7.2 16.62H3Q1.38 16.62 1.38 15V9Q1.38 7.38 3 7.38H7.2L13.71 2.31Q14.14 1.97 14.63 2.21ZM13.38 4.79 8.38 8.68V15.32L13.38 19.21V4.79ZM3.12 9.12V14.88H6.62V9.12H3.12ZM23.38 12V12Q23.38 14.91 21.43 17.08Q20.85 17.72 20.21 17.14Q19.56 16.57 20.13 15.92Q21.63 14.24 21.63 12Q21.63 9.76 20.13 8.08Q19.78 7.71 19.94 7.22Q20.1 6.74 20.6 6.63Q21.1 6.53 21.43 6.92Q23.38 9.09 23.38 12ZM18.66 9.44Q20.91 12 18.66 14.56Q18.08 15.2 17.43 14.63Q16.78 14.06 17.34 13.41Q18.58 12 17.34 10.6Q16.78 9.94 17.43 9.37Q18.08 8.8 18.65 9.44ZM19.43 11.28C19.52 11.76 19.52 12.24 19.43 12.72Q19.62 12 19.43 11.28Z", fill: "currentColor" }),
  VolumeMute: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M14.73 2.42H14.73C14.91 2.57 15.01 2.79 15 3.02V20.97C15.01 21.24 14.87 21.5 14.64 21.64C14.37 21.8 14.04 21.78 13.79 21.59L7.65 16.81C7.55 16.74 7.5 16.63 7.5 16.51V7.49C7.5 7.37 7.56 7.26 7.65 7.19L13.8 2.41C14.07 2.19 14.46 2.2 14.73 2.42ZM5.62 7.5C5.83 7.5 6 7.67 6 7.88V16.12C6 16.33 5.83 16.5 5.62 16.5H3C2.17 16.5 1.5 15.83 1.5 15V9C1.5 8.17 2.17 7.5 3 7.5ZM23.03 13.72C23.32 14.01 23.32 14.49 23.03 14.78C22.74 15.07 22.26 15.07 21.97 14.78L20.25 13.06L18.53 14.78C18.24 15.07 17.76 15.07 17.47 14.78C17.18 14.49 17.18 14.01 17.47 13.72L19.19 12L17.47 10.28C17.18 9.99 17.18 9.51 17.47 9.22C17.76 8.93 18.24 8.93 18.53 9.22L20.25 10.94L21.97 9.22C22.26 8.93 22.74 8.93 23.03 9.22C23.32 9.51 23.32 9.99 23.03 10.28L21.31 12Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M14.63 2.21Q15.13 2.45 15.12 3V21Q15.12 21.55 14.63 21.79Q14.14 22.03 13.71 21.69L7.2 16.62H3Q1.38 16.62 1.38 15V9Q1.38 7.38 3 7.38H7.2L13.71 2.31Q14.14 1.97 14.63 2.21ZM13.38 4.79 8.38 8.68V15.32L13.38 19.21V4.79ZM23.12 13.63Q23.74 14.25 23.12 14.87Q22.86 15.13 22.5 15.13Q22.14 15.13 21.88 14.87L20.25 13.24L18.62 14.87Q18.36 15.13 18 15.13Q17.64 15.13 17.38 14.87Q16.76 14.25 17.38 13.63L19.01 12L17.38 10.37Q16.76 9.75 17.38 9.13Q17.64 8.87 18 8.87Q18.36 8.87 18.62 9.13L20.25 10.76L21.88 9.13Q22.14 8.87 22.5 8.87Q22.86 8.87 23.12 9.13Q23.74 9.75 23.12 10.37L21.49 12L23.12 13.63ZM3.12 9.12V14.88H6.62V9.12H3.12Z", fill: "currentColor" }),
  File: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M20.03 7.72C20.17 7.86 20.25 8.05 20.25 8.25V20.25C20.25 21.08 19.58 21.75 18.75 21.75H5.25C4.42 21.75 3.75 21.08 3.75 20.25V3.75C3.75 2.92 4.42 2.25 5.25 2.25H14.25C14.45 2.25 14.64 2.33 14.78 2.47ZM14.25 8.25H18.38L14.25 4.12Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M20.12 7.63Q20.38 7.89 20.38 8.25V20.25Q20.38 21.88 18.75 21.88H5.25Q3.62 21.88 3.62 20.25V3.75Q3.62 3.08 4.1 2.6Q4.58 2.12 5.25 2.13L14.25 2.12Q14.61 2.12 14.87 2.38L20.12 7.63ZM18.62 20.12V9.12H14.25Q13.38 9.12 13.38 8.25V3.88H5.38V20.12H18.62ZM15.12 5.11V7.38H17.39L15.12 5.11Z", fill: "currentColor" }),
  Category: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M11.25 5.25V9.75C11.25 10.58 10.58 11.25 9.75 11.25H5.25C4.42 11.25 3.75 10.58 3.75 9.75V5.25C3.75 4.42 4.42 3.75 5.25 3.75H9.75C10.58 3.75 11.25 4.42 11.25 5.25ZM18.75 3.75C19.58 3.75 20.25 4.42 20.25 5.25V9.75C20.25 10.58 19.58 11.25 18.75 11.25H14.25C13.42 11.25 12.75 10.58 12.75 9.75V5.25C12.75 4.42 13.42 3.75 14.25 3.75ZM9.75 12.75C10.58 12.75 11.25 13.42 11.25 14.25V18.75C11.25 19.58 10.58 20.25 9.75 20.25H5.25C4.42 20.25 3.75 19.58 3.75 18.75V14.25C3.75 13.42 4.42 12.75 5.25 12.75ZM18.75 12.75C19.58 12.75 20.25 13.42 20.25 14.25V18.75C20.25 19.58 19.58 20.25 18.75 20.25H14.25C13.42 20.25 12.75 19.58 12.75 18.75V14.25C12.75 13.42 13.42 12.75 14.25 12.75Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M9.75 3.62Q11.38 3.62 11.38 5.25V9.75Q11.38 11.38 9.75 11.38H5.25Q3.62 11.38 3.62 9.75V5.25Q3.62 3.62 5.25 3.62ZM18.75 3.62Q20.38 3.62 20.38 5.25V9.75Q20.38 11.38 18.75 11.38H14.25Q12.62 11.38 12.62 9.75V5.25Q12.62 3.62 14.25 3.62ZM9.75 12.62Q11.38 12.62 11.38 14.25V18.75Q11.38 20.38 9.75 20.38H5.25Q3.62 20.38 3.62 18.75V14.25Q3.62 12.62 5.25 12.62ZM18.75 12.62Q20.38 12.62 20.38 14.25V18.75Q20.38 20.38 18.75 20.38H14.25Q12.62 20.38 12.62 18.75V14.25Q12.62 12.62 14.25 12.62ZM9.62 9.62V5.38H5.38V9.62H9.62ZM18.62 9.62V5.38H14.38V9.62H18.62ZM9.62 18.62V14.38H5.38V18.62H9.62ZM18.62 18.62V14.38H14.38V18.62H18.62Z", fill: "currentColor" }),
  Peace: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M21.75 12C21.75 17.38 17.38 21.75 12 21.75C6.62 21.75 2.25 17.38 2.25 12C2.25 6.62 6.62 2.25 12 2.25C17.38 2.26 21.74 6.62 21.75 12ZM20.25 12C20.25 7.44 16.56 3.75 12 3.75C7.44 3.75 3.75 7.44 3.75 12C3.75 16.56 7.44 20.25 12 20.25C16.55 20.24 20.24 16.55 20.25 12ZM5.25 12C5.25 8.56 7.84 5.68 11.25 5.29V11.61L6.08 15.23C5.53 14.24 5.25 13.13 5.25 12ZM12.75 5.29C14.98 5.54 16.95 6.89 17.99 8.88C19.02 10.88 19 13.26 17.92 15.23L12.75 11.61ZM12.75 13.44 17.06 16.46C15.96 17.72 14.42 18.52 12.75 18.71ZM11.25 18.71C9.58 18.52 8.05 17.72 6.94 16.46L11.25 13.44Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M12 2.12Q16.09 2.13 18.98 5.02Q21.87 7.91 21.88 12Q21.88 16.09 18.98 18.98Q16.09 21.88 12 21.88Q7.91 21.88 5.02 18.98Q2.13 16.09 2.13 12Q2.12 7.91 5.02 5.02Q7.91 2.13 12 2.12ZM11.12 3.92Q6.81 4.37 4.8 8.25Q2.78 12.12 4.88 15.92L11.12 11.54V3.92ZM20.12 12Q20.12 8.85 18 6.52Q15.92 4.25 12.88 3.92V11.54L19.12 15.92Q20.13 14.09 20.12 12ZM11.12 13.68 5.89 17.35Q7.97 19.74 11.12 20.08V13.68ZM18.11 17.35 12.88 13.68V20.08Q16.03 19.74 18.11 17.35Z", fill: "currentColor" }),
  Eye: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M23.19 11.7C23.27 11.89 23.27 12.11 23.19 12.31C23.15 12.38 22.36 14.14 20.59 15.91C18.24 18.26 15.27 19.5 12 19.5C8.73 19.5 5.76 18.26 3.41 15.91C1.64 14.14 0.85 12.38 0.81 12.31C0.73 12.11 0.73 11.89 0.81 11.7C0.84 11.62 1.64 9.86 3.41 8.1C5.76 5.74 8.73 4.5 12 4.5C15.27 4.5 18.24 5.74 20.59 8.1C22.36 9.86 23.15 11.62 23.19 11.7ZM12 15.75C14.07 15.75 15.75 14.07 15.75 12C15.75 9.93 14.07 8.25 12 8.25C9.93 8.25 8.25 9.93 8.25 12C8.25 14.07 9.93 15.75 12 15.75Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M23.3 11.65 23.3 11.65Q23.46 12 23.3 12.36Q22.49 14.19 20.68 15.99Q17.05 19.62 12 19.62Q6.95 19.62 3.32 15.99Q1.51 14.19 0.7 12.36Q0.54 12 0.7 11.65Q1.4 9.92 3.32 8.01Q6.95 4.38 12 4.38Q17.05 4.38 20.68 8.01Q22.49 9.81 23.3 11.65ZM12 17.88Q18.34 17.88 21.52 12Q20.66 10.45 19.41 9.21Q16.3 6.12 12 6.12Q7.7 6.12 4.59 9.21Q3.34 10.45 2.49 12Q3.34 13.55 4.59 14.79Q7.7 17.88 12 17.88ZM12 7.38Q13.91 7.38 15.27 8.73Q16.62 10.09 16.62 12Q16.62 13.92 15.27 15.27Q13.92 16.62 12 16.62Q10.08 16.62 8.73 15.27Q7.38 13.92 7.38 12Q7.38 10.08 8.73 8.73Q10.08 7.38 12 7.38ZM12 14.88Q12.87 14.88 13.48 14.61C13.95 14.34 14.34 13.95 14.61 13.48Q14.88 12.87 14.88 12Q14.88 11.13 14.61 10.52C14.34 10.05 13.95 9.66 13.48 9.39Q12.87 9.12 12 9.12Q11.13 9.12 10.52 9.39C10.05 9.66 9.66 10.05 9.39 10.52Q9.12 11.13 9.12 12Q9.12 12.87 9.39 13.48C9.66 13.95 10.05 14.34 10.52 14.61Q11.13 14.88 12 14.88Z", fill: "currentColor" }),
  EyeBlind: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M20.06 19.75C20.24 19.94 20.3 20.22 20.22 20.48C20.14 20.74 19.93 20.93 19.66 20.99C19.4 21.05 19.12 20.96 18.94 20.75L16.88 18.48C15.34 19.16 13.68 19.51 12 19.5C8.73 19.5 5.76 18.26 3.41 15.91C1.64 14.14 0.84 12.38 0.81 12.31C0.73 12.11 0.73 11.89 0.81 11.7C0.84 11.62 1.64 9.86 3.41 8.1C4.11 7.39 4.9 6.76 5.75 6.24L3.94 4.25C3.76 4.06 3.7 3.78 3.78 3.52C3.86 3.26 4.07 3.07 4.34 3.01C4.6 2.95 4.88 3.04 5.05 3.25ZM9.06 5.43C8.97 5.33 8.94 5.19 8.98 5.06C9.02 4.93 9.13 4.84 9.26 4.81C10.16 4.6 11.08 4.5 12 4.5C15.27 4.5 18.24 5.74 20.59 8.1C22.36 9.86 23.15 11.62 23.19 11.7C23.27 11.89 23.27 12.11 23.19 12.31C23.15 12.38 22.36 14.14 20.59 15.91Q20.19 16.31 19.77 16.66C19.61 16.79 19.38 16.78 19.25 16.63ZM13.92 15.22 8.98 9.78C7.93 11.22 8.03 13.2 9.23 14.52C10.43 15.83 12.38 16.13 13.92 15.22Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M5.15 3.16 20.15 19.66Q20.49 20.03 20.34 20.52Q20.19 21.01 19.69 21.11Q19.19 21.22 18.85 20.84L16.85 18.64Q14.53 19.64 12 19.62Q6.95 19.62 3.32 15.99Q1.51 14.19 0.7 12.36Q0.54 12 0.7 11.65Q2.16 8.34 5.56 6.21L3.85 4.34Q3.51 3.97 3.66 3.48Q3.81 2.99 4.31 2.89Q4.81 2.78 5.15 3.16L5.15 3.16ZM12 17.88Q13.86 17.89 15.6 17.25L14.42 15.95Q11.18 17.95 8.6 15.1Q6.01 12.26 8.31 9.23L6.76 7.53Q4.03 9.13 2.49 12Q3.34 13.55 4.59 14.79Q7.7 17.88 12 17.88ZM23.29 12.38Q22.3 14.57 20.14 16.5Q19.76 16.85 19.28 16.69Q18.79 16.54 18.69 16.04Q18.59 15.53 18.97 15.2Q20.51 13.81 21.52 12Q20.66 10.45 19.41 9.2Q16.3 6.12 12 6.12Q11.1 6.12 10.21 6.27Q9.71 6.36 9.38 5.97Q9.06 5.58 9.24 5.1Q9.42 4.62 9.92 4.54Q10.95 4.37 12 4.38Q17.05 4.38 20.68 8.01Q22.49 9.81 23.3 11.65Q23.46 12 23.3 12.36Q23.29 12.37 23.29 12.38ZM12.54 9.18 12.54 9.18Q12.18 9.11 11.98 8.81Q11.78 8.51 11.84 8.15Q11.91 7.8 12.21 7.59Q12.51 7.39 12.87 7.46Q16.27 8.12 16.6 11.57Q16.68 12.44 15.81 12.52L15.81 12.52Q15.77 12.52 15.73 12.52Q14.93 12.52 14.86 11.72Q14.65 9.59 12.54 9.18ZM13.2 14.62 9.51 10.56Q8.43 12.35 9.87 13.93Q11.32 15.52 13.2 14.62ZM12.38 16.48C11.74 16.53 11.1 16.44 10.5 16.23Q11.4 16.62 12.38 16.48ZM7.66 13.1C7.5 12.48 7.47 11.84 7.59 11.21Q7.35 12.17 7.66 13.1Z", fill: "currentColor" }),
  Warning: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M12 2.25C17.38 2.26 21.74 6.62 21.75 12C21.75 17.38 17.38 21.75 12 21.75C6.62 21.75 2.25 17.38 2.25 12C2.25 6.62 6.62 2.25 12 2.25ZM11.25 7.5V12.75C11.25 13.16 11.59 13.5 12 13.5C12.41 13.5 12.75 13.16 12.75 12.75V7.5C12.75 7.09 12.41 6.75 12 6.75C11.59 6.75 11.25 7.09 11.25 7.5ZM12 17.25C12.62 17.25 13.12 16.75 13.12 16.12C13.12 15.5 12.62 15 12 15C11.38 15 10.88 15.5 10.88 16.12C10.88 16.75 11.38 17.25 12 17.25Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M12 2.12Q16.09 2.13 18.98 5.02Q21.87 7.91 21.88 12Q21.88 16.09 18.98 18.98Q16.09 21.88 12 21.88Q7.91 21.88 5.02 18.98Q2.13 16.09 2.13 12Q2.12 7.91 5.02 5.02Q7.91 2.13 12 2.12ZM12 20.12H12Q15.36 20.12 17.74 17.74Q20.12 15.36 20.12 12Q20.12 8.63 17.75 6.25Q15.37 3.87 12 3.87Q8.63 3.88 6.25 6.25Q3.87 8.63 3.87 12Q3.88 15.37 6.25 17.75Q8.63 20.12 12 20.12ZM11.12 12.75V7.5Q11.12 6.62 12 6.62Q12.88 6.62 12.88 7.5V12.75Q12.88 13.62 12 13.62Q11.12 13.62 11.12 12.75ZM13.25 16.12Q13.25 17.38 12 17.38Q10.75 17.38 10.75 16.12Q10.75 14.88 12 14.88Q13.25 14.88 13.25 16.12Z", fill: "currentColor" }),
  Funnel: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M21.36 6.26 21.35 6.27 15 13.05V18.25C15 18.75 14.75 19.22 14.33 19.5L11.33 21.5C10.87 21.81 10.28 21.84 9.79 21.57C9.3 21.31 9 20.8 9 20.25V13.05L2.65 6.27L2.64 6.26C2.24 5.82 2.14 5.19 2.38 4.64C2.62 4.1 3.16 3.75 3.75 3.75H20.25C20.84 3.75 21.38 4.1 21.62 4.64C21.86 5.19 21.76 5.82 21.36 6.26Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M21.45 6.34 21.44 6.35Q21.44 6.35 21.44 6.35L15.12 13.1V18.25Q15.13 19.12 14.4 19.6L11.4 21.6Q10.59 22.14 9.73 21.68Q8.87 21.22 8.88 20.25V13.1L2.56 6.35Q2.56 6.35 2.56 6.35L2.55 6.34Q1.84 5.56 2.27 4.59Q2.69 3.63 3.75 3.63L20.25 3.62Q21.31 3.62 21.73 4.59L21.73 4.59L21.73 4.59Q22.17 5.56 21.45 6.34ZM10.62 20.02 13.38 18.18V12.75Q13.38 12.41 13.61 12.16L19.96 5.38H4.04L10.39 12.15Q10.63 12.4 10.62 12.75V20.02Z", fill: "currentColor" }),
  Bookmark: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M17.25 3C18.08 3 18.75 3.67 18.75 4.5V21C18.75 21.27 18.6 21.52 18.36 21.65C18.13 21.79 17.83 21.78 17.6 21.64L12 18.13L6.4 21.64C6.17 21.78 5.88 21.79 5.64 21.66C5.4 21.52 5.25 21.27 5.25 21V4.5C5.25 3.67 5.92 3 6.75 3Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M17.25 2.88Q18.88 2.88 18.88 4.5V21Q18.87 21.51 18.42 21.76Q17.97 22.01 17.54 21.74L12 18.28L6.46 21.74Q6.03 22.01 5.58 21.77Q5.13 21.52 5.12 21V4.5Q5.12 3.83 5.6 3.35Q6.08 2.88 6.75 2.88ZM17.12 19.42V4.62H6.88V19.42L11.54 16.51Q12 16.22 12.46 16.51L17.12 19.42Z", fill: "currentColor" }),
  Inbox: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M19.5 3C20.33 3 21 3.67 21 4.5V19.5C21 20.33 20.33 21 19.5 21H4.5C3.67 21 3 20.33 3 19.5V4.5C3 3.67 3.67 3 4.5 3ZM19.5 19.5V15.75H16.81L15 17.56C14.72 17.84 14.34 18 13.94 18H10.06C9.66 18 9.28 17.84 9 17.56L7.19 15.75H4.5V19.5Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M19.5 2.88Q21.12 2.88 21.12 4.5V19.5Q21.12 21.12 19.5 21.12H4.5Q3.83 21.12 3.35 20.65Q2.88 20.17 2.88 19.5L2.88 4.5Q2.88 3.83 3.35 3.35Q3.83 2.88 4.5 2.88ZM19.38 4.62H4.62V14.12H7.19Q7.86 14.12 8.34 14.6L10.11 16.38H13.89L15.66 14.6Q16.14 14.12 16.81 14.12H19.38V4.62ZM19.38 19.38V15.88H16.86L15.09 17.65Q14.61 18.13 13.94 18.12H10.06Q9.39 18.13 8.91 17.65L7.14 15.88H4.62V19.38H19.38Z", fill: "currentColor" }),
  Thread: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M21.76 17.51 22.44 19.83C22.59 20.35 22.45 20.92 22.06 21.31C21.67 21.7 21.1 21.84 20.58 21.69L18.26 21.01C16.41 21.9 14.28 21.99 12.37 21.27C10.45 20.55 8.91 19.08 8.1 17.2C7.28 17.1 6.49 16.86 5.74 16.51L3.42 17.19C2.9 17.34 2.33 17.2 1.94 16.81C1.55 16.42 1.41 15.85 1.56 15.33L2.24 13.01C1.07 10.56 1.31 7.67 2.88 5.45C4.44 3.23 7.08 2.03 9.79 2.31C12.49 2.59 14.82 4.31 15.9 6.81C18.3 7.09 20.42 8.53 21.58 10.65C22.74 12.77 22.81 15.33 21.76 17.51ZM20.23 17.65C20.18 17.46 20.2 17.25 20.29 17.08C21.17 15.44 21.24 13.48 20.47 11.78C19.7 10.08 18.19 8.84 16.38 8.41C16.75 10.46 16.26 12.58 15 14.25C13.75 15.92 11.86 16.99 9.78 17.21C11.39 20.04 14.96 21.08 17.83 19.54C18.01 19.45 18.21 19.43 18.4 19.48L21 20.25Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M18.27 21.14Q15.35 22.53 12.32 21.39Q9.3 20.26 8.02 17.31Q6.82 17.16 5.73 16.64L3.46 17.31Q2.53 17.58 1.85 16.9Q1.17 16.22 1.44 15.29L2.11 13.02Q0.21 9.01 2.78 5.38Q5.35 1.72 9.8 2.18Q14.21 2.64 15.98 6.69Q19.82 7.18 21.69 10.59Q23.56 14.01 21.89 17.52L22.56 19.79Q22.83 20.72 22.15 21.4Q21.47 22.08 20.54 21.81L18.27 21.14ZM5.81 14.83Q6.04 14.83 6.23 14.94Q7.32 15.52 8.32 15.72C9.66 15.87 11.01 15.57 12.16 14.86Q12.98 14.25 13.72 13.26Q14.45 12.26 14.8 11.3C15.14 10 15.04 8.62 14.51 7.38Q14.03 6.48 13.15 5.6Q12.28 4.73 11.37 4.24C10.14 3.71 8.76 3.61 7.46 3.96Q6.49 4.3 5.5 5.04Q4.5 5.77 3.89 6.6C3.19 7.74 2.88 9.09 3.03 10.43Q3.23 11.43 3.82 12.53Q3.99 12.84 3.89 13.18L3.18 15.57L5.57 14.86Q5.69 14.83 5.81 14.83ZM20.82 20.07 20.11 17.68Q20.1 17.66 20.1 17.64Q20.02 17.32 20.18 17.02Q21.55 14.47 20.36 11.83Q19.2 9.28 16.53 8.58Q17.04 11.74 15.1 14.33Q13.17 16.91 9.99 17.31Q11.17 19.25 13.37 19.89Q15.67 20.56 17.78 19.43Q18.09 19.26 18.43 19.36L20.82 20.07Z", fill: "currentColor" }),
  ThreadPlus: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M18.71 18.42 19.3 20.41C19.43 20.86 19.3 21.35 18.97 21.69C18.64 22.02 18.15 22.15 17.69 22.01L15.7 21.43C14.12 22.19 12.28 22.27 10.63 21.66C8.98 21.04 7.66 19.77 6.97 18.15C6.26 18.06 5.58 17.86 4.94 17.56L2.95 18.14C2.49 18.28 2 18.15 1.67 17.82C1.33 17.48 1.21 16.99 1.34 16.54L1.93 14.55C0.92 12.44 1.13 9.95 2.47 8.04C3.82 6.14 6.09 5.1 8.42 5.35C10.74 5.59 12.75 7.07 13.67 9.21C14.76 9.34 15.78 9.75 16.64 10.36Q16.8 11.79 18.21 11.95C18.33 12.13 18.45 12.32 18.56 12.52C19.56 14.35 19.61 16.54 18.71 18.42ZM17.4 18.54C17.35 18.37 17.37 18.2 17.45 18.05C18.21 16.64 18.26 14.95 17.6 13.49C16.95 12.03 15.64 10.96 14.09 10.59C14.41 12.36 13.98 14.18 12.9 15.62C11.83 17.05 10.2 17.97 8.41 18.16C9.8 20.6 12.87 21.49 15.34 20.17C15.49 20.09 15.66 20.07 15.82 20.12L18.06 20.77ZM23.77 5.6Q23.77 6.38 23 6.38H19.38V10Q19.38 10.78 18.6 10.78Q17.83 10.78 17.83 10V6.38H14.2Q13.43 6.38 13.43 5.6Q13.43 4.82 14.2 4.82H17.83V1.2Q17.83 0.43 18.6 0.43Q19.38 0.43 19.38 1.2V4.82H23Q23.77 4.82 23.77 5.6Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M15.71 21.56Q13.2 22.75 10.59 21.77Q7.99 20.8 6.88 18.26Q5.86 18.13 4.93 17.69L2.98 18.26Q2.17 18.5 1.58 17.9Q0.99 17.31 1.22 16.5L1.8 14.56Q0.16 11.1 2.37 7.97Q4.59 4.82 8.43 5.22Q12.23 5.62 13.76 9.1Q15.4 9.31 16.63 10.14Q16.69 11.86 18.38 11.97Q18.53 12.2 18.67 12.46Q20.28 15.4 18.84 18.43L19.42 20.38Q19.65 21.18 19.06 21.78Q18.47 22.37 17.66 22.13ZM5 16.09Q5.19 16.1 5.37 16.19Q6.42 16.75 7.37 16.9C8.38 16.97 9.39 16.74 10.27 16.25Q11.07 15.71 11.78 14.75Q12.49 13.79 12.78 12.86C12.99 11.88 12.92 10.85 12.56 9.91Q12.14 9.03 11.3 8.19Q10.45 7.34 9.58 6.93C8.64 6.57 7.61 6.49 6.63 6.71Q5.7 6.99 4.74 7.71Q3.78 8.42 3.24 9.22C2.75 10.1 2.52 11.11 2.59 12.11Q2.73 13.07 3.3 14.12Q3.45 14.4 3.36 14.7L2.76 16.72L4.78 16.13Q4.89 16.09 5 16.09ZM17.88 20.59 17.28 18.57Q17.27 18.55 17.27 18.54Q17.2 18.25 17.34 17.99Q18.51 15.8 17.49 13.54Q16.51 11.37 14.24 10.76Q14.67 13.47 13 15.69Q11.34 17.91 8.62 18.26Q9.63 19.91 11.5 20.45Q13.47 21.02 15.28 20.06Q15.56 19.91 15.86 20ZM23.77 5.6Q23.77 6.38 23 6.38H19.38V10Q19.38 10.78 18.6 10.78Q17.83 10.78 17.83 10V6.38H14.2Q13.43 6.38 13.43 5.6Q13.43 4.82 14.2 4.82H17.83V1.2Q17.83 0.43 18.6 0.43Q19.38 0.43 19.38 1.2V4.82H23Q23.77 4.82 23.77 5.6Z", fill: "currentColor" }),
  ThreadUnread: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M21.76 17.51 22.44 19.83C22.59 20.35 22.45 20.92 22.06 21.31C21.67 21.7 21.1 21.84 20.58 21.69L18.26 21.01C16.41 21.9 14.28 21.99 12.37 21.27C10.45 20.55 8.91 19.08 8.1 17.2C7.28 17.1 6.49 16.86 5.74 16.51L3.42 17.19C2.9 17.34 2.33 17.2 1.94 16.81C1.55 16.42 1.41 15.85 1.56 15.33L2.24 13.01C1.07 10.56 1.31 7.67 2.88 5.45C4.44 3.23 7.08 2.03 9.79 2.31C11.4 2.48 12.89 3.16 14.05 4.22Q14 4.6 14 5Q14 7.07 15.46 8.54Q15.94 9.02 16.49 9.34C16.59 11.09 16.07 12.83 15 14.25C13.75 15.92 11.86 16.99 9.78 17.21C11.39 20.04 14.96 21.08 17.83 19.54C18.01 19.45 18.21 19.43 18.4 19.48L21 20.25L20.23 17.65C20.18 17.46 20.2 17.25 20.29 17.08C21.17 15.44 21.24 13.48 20.47 11.78C20.17 11.11 19.74 10.5 19.23 10Q20.13 9.96 20.91 9.64C21.16 9.95 21.38 10.29 21.58 10.65C22.74 12.77 22.81 15.33 21.76 17.51ZM22.5 5C22.5 6.93 20.93 8.5 19 8.5C17.07 8.5 15.5 6.93 15.5 5C15.5 3.07 17.07 1.5 19 1.5C20.93 1.5 22.5 3.07 22.5 5Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M18.27 21.14Q15.35 22.53 12.32 21.39Q9.3 20.26 8.02 17.31Q6.82 17.16 5.73 16.64L3.46 17.31Q2.53 17.58 1.85 16.9Q1.17 16.22 1.44 15.29L2.11 13.02Q0.21 9.01 2.78 5.38Q5.35 1.72 9.8 2.18Q12.41 2.46 14.1 3.98Q14 4.47 14 5Q14 7.07 15.46 8.54Q16 9.08 16.63 9.42Q16.78 12.09 15.1 14.33Q13.17 16.91 9.99 17.31Q11.17 19.25 13.37 19.89Q15.67 20.56 17.78 19.43Q18.09 19.26 18.43 19.36L20.82 20.07L20.11 17.68Q20.1 17.66 20.1 17.64Q20.02 17.32 20.18 17.02Q21.55 14.47 20.36 11.83Q19.87 10.75 19.1 10Q20.15 9.98 21.05 9.58Q21.39 10.05 21.69 10.59Q23.56 14.01 21.89 17.52L22.56 19.79Q22.83 20.72 22.15 21.4Q21.47 22.08 20.54 21.81ZM5.81 14.83Q6.04 14.83 6.23 14.94Q7.32 15.52 8.32 15.72C9.66 15.87 11.01 15.57 12.16 14.86Q12.98 14.25 13.72 13.26Q14.45 12.26 14.8 11.3C15.14 10 15.04 8.62 14.51 7.38Q14.03 6.48 13.15 5.6Q12.28 4.73 11.37 4.24C10.14 3.71 8.76 3.61 7.46 3.96Q6.49 4.3 5.5 5.04Q4.5 5.77 3.89 6.6C3.19 7.74 2.88 9.09 3.03 10.43Q3.23 11.43 3.82 12.53Q3.99 12.84 3.89 13.18L3.18 15.57L5.57 14.86Q5.69 14.83 5.81 14.83ZM22.5 5C22.5 6.93 20.93 8.5 19 8.5C17.07 8.5 15.5 6.93 15.5 5C15.5 3.07 17.07 1.5 19 1.5C20.93 1.5 22.5 3.07 22.5 5Z", fill: "currentColor" }),
  ThreadReply: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M18.71 18.42 19.3 20.41C19.43 20.86 19.3 21.35 18.97 21.69C18.64 22.02 18.15 22.15 17.69 22.01L15.7 21.43C14.12 22.19 12.28 22.27 10.63 21.66C8.98 21.04 7.66 19.77 6.97 18.15C6.26 18.06 5.58 17.86 4.94 17.56L2.95 18.14C2.49 18.28 2 18.15 1.67 17.82C1.33 17.48 1.21 16.99 1.34 16.54L1.93 14.55C0.92 12.44 1.13 9.95 2.47 8.04C3.82 6.14 6.09 5.1 8.42 5.35C10.74 5.59 12.75 7.07 13.67 9.21C15.74 9.46 17.56 10.69 18.56 12.52C19.56 14.35 19.61 16.54 18.71 18.42ZM17.4 18.54C17.35 18.37 17.37 18.2 17.45 18.05C18.21 16.64 18.26 14.95 17.6 13.49C16.95 12.03 15.64 10.96 14.09 10.59C14.41 12.36 13.98 14.18 12.9 15.62C11.83 17.05 10.2 17.97 8.41 18.16C9.8 20.6 12.87 21.49 15.34 20.17C15.49 20.09 15.66 20.07 15.82 20.12L18.06 20.77ZM24.17 9.2Q24.17 9.98 23.4 9.98Q22.62 9.98 22.62 9.2Q22.62 7.98 22.25 7.12C21.88 6.47 21.33 5.92 20.68 5.55Q19.82 5.18 18.6 5.18L15.67 5.18L16.75 6.25Q16.98 6.48 16.98 6.8Q16.98 7.12 16.75 7.35Q16.52 7.58 16.2 7.58Q15.88 7.58 15.65 7.35L13.25 4.95Q13.02 4.72 13.02 4.4Q13.02 4.08 13.25 3.85L15.65 1.45Q15.88 1.22 16.2 1.22Q16.52 1.22 16.75 1.45Q16.98 1.68 16.98 2Q16.98 2.32 16.75 2.55L15.67 3.62H18.6Q20.91 3.63 22.54 5.26Q24.17 6.89 24.17 9.2Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M15.71 21.56Q13.2 22.75 10.59 21.77Q7.99 20.8 6.88 18.26Q5.86 18.13 4.93 17.69L2.98 18.26Q2.17 18.5 1.58 17.9Q0.99 17.31 1.22 16.5L1.8 14.56Q0.16 11.1 2.37 7.97Q4.59 4.82 8.43 5.22Q12.23 5.62 13.76 9.1Q17.06 9.52 18.67 12.46Q20.28 15.4 18.84 18.43L19.42 20.38Q19.65 21.18 19.06 21.78Q18.47 22.37 17.66 22.13ZM5 16.09Q5.19 16.1 5.37 16.19Q6.42 16.75 7.37 16.9C8.38 16.97 9.39 16.74 10.27 16.25Q11.07 15.71 11.78 14.75Q12.49 13.79 12.78 12.86C12.99 11.88 12.92 10.85 12.56 9.91Q12.14 9.03 11.3 8.19Q10.45 7.34 9.58 6.93C8.64 6.57 7.61 6.49 6.63 6.71Q5.7 6.99 4.74 7.71Q3.78 8.42 3.24 9.22C2.75 10.1 2.52 11.11 2.59 12.11Q2.73 13.07 3.3 14.12Q3.45 14.4 3.36 14.7L2.76 16.72L4.78 16.13Q4.89 16.09 5 16.09ZM17.88 20.59 17.28 18.57Q17.27 18.55 17.27 18.54Q17.2 18.25 17.34 17.99Q18.51 15.8 17.49 13.54Q16.51 11.37 14.24 10.76Q14.67 13.47 13 15.69Q11.34 17.91 8.62 18.26Q9.63 19.91 11.5 20.45Q13.47 21.02 15.28 20.06Q15.56 19.91 15.86 20ZM24.17 9.2Q24.17 9.98 23.4 9.98Q22.62 9.98 22.62 9.2Q22.62 7.98 22.25 7.12C21.88 6.47 21.33 5.92 20.68 5.55Q19.82 5.18 18.6 5.18L15.67 5.18L16.75 6.25Q16.98 6.48 16.98 6.8Q16.98 7.12 16.75 7.35Q16.52 7.58 16.2 7.58Q15.88 7.58 15.65 7.35L13.25 4.95Q13.02 4.72 13.02 4.4Q13.02 4.08 13.25 3.85L15.65 1.45Q15.88 1.22 16.2 1.22Q16.52 1.22 16.75 1.45Q16.98 1.68 16.98 2Q16.98 2.32 16.75 2.55L15.67 3.62H18.6Q20.91 3.63 22.54 5.26Q24.17 6.89 24.17 9.2Z", fill: "currentColor" }),
  Monitor: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M21.75 6V16.5C21.75 17.74 20.74 18.75 19.5 18.75H4.5C3.26 18.75 2.25 17.74 2.25 16.5V6C2.25 4.76 3.26 3.75 4.5 3.75H19.5C20.74 3.75 21.75 4.76 21.75 6ZM15 20.25C15.41 20.25 15.75 20.59 15.75 21C15.75 21.41 15.41 21.75 15 21.75H9C8.59 21.75 8.25 21.41 8.25 21C8.25 20.59 8.59 20.25 9 20.25Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M19.5 3.62Q21.88 3.62 21.88 6V16.5Q21.88 18.88 19.5 18.88H4.5Q2.13 18.88 2.12 16.5L2.12 6Q2.12 3.62 4.5 3.62ZM20.12 16.5V6Q20.12 5.38 19.5 5.38H4.5Q3.88 5.38 3.88 6V16.5Q3.88 17.12 4.5 17.12H19.5Q20.12 17.12 20.12 16.5ZM15.88 21Q15.88 21.88 15 21.88H9Q8.12 21.88 8.12 21Q8.12 20.12 9 20.12H15Q15.88 20.12 15.88 21ZM3.05 4.28Q2.9 4.4 2.78 4.55C2.86 4.45 2.95 4.36 3.05 4.28ZM21.22 4.55Q21.1 4.4 20.95 4.28C21.05 4.36 21.14 4.45 21.22 4.55ZM2.78 17.95Q2.9 18.1 3.05 18.22C2.95 18.14 2.86 18.05 2.78 17.95ZM20.95 18.22Q21.1 18.1 21.22 17.95C21.14 18.05 21.05 18.14 20.95 18.22Z", fill: "currentColor" }),
  ScreenShare: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M21.75 6V16.5C21.75 17.74 20.74 18.75 19.5 18.75H4.5C3.26 18.75 2.25 17.74 2.25 16.5V6C2.25 4.76 3.26 3.75 4.5 3.75H19.5C20.74 3.75 21.75 4.76 21.75 6ZM14.78 9.97 12.53 7.72C12.39 7.58 12.2 7.5 12 7.5C11.8 7.5 11.61 7.58 11.47 7.72L9.22 9.97C8.93 10.26 8.93 10.74 9.22 11.03C9.51 11.32 9.99 11.32 10.28 11.03L11.25 10.06V14.25C11.25 14.66 11.59 15 12 15C12.41 15 12.75 14.66 12.75 14.25V10.06L13.72 11.03C14.01 11.32 14.49 11.32 14.78 11.03C15.07 10.74 15.07 10.26 14.78 9.97ZM15.75 21C15.75 21.41 15.41 21.75 15 21.75H9C8.59 21.75 8.25 21.41 8.25 21C8.25 20.59 8.59 20.25 9 20.25H15C15.41 20.25 15.75 20.59 15.75 21Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M19.5 3.62Q21.88 3.62 21.88 6V16.5Q21.88 18.88 19.5 18.88H4.5Q2.13 18.88 2.12 16.5L2.12 6Q2.12 3.62 4.5 3.62ZM20.12 16.5V6Q20.12 5.38 19.5 5.38H4.5Q3.88 5.38 3.88 6V16.5Q3.88 17.12 4.5 17.12H19.5Q20.12 17.12 20.12 16.5ZM14.87 9.88Q15.49 10.5 14.87 11.12Q14.25 11.74 13.63 11.12L12.88 10.36V14.25Q12.88 15.12 12 15.12Q11.12 15.12 11.12 14.25V10.36L10.37 11.12Q9.75 11.74 9.13 11.12Q8.51 10.5 9.13 9.88L11.38 7.63Q11.64 7.37 12 7.37Q12.36 7.37 12.62 7.63ZM15.88 21Q15.88 21.88 15 21.88H9Q8.12 21.88 8.12 21Q8.12 20.12 9 20.12H15Q15.88 20.12 15.88 21ZM3.05 4.28Q2.9 4.4 2.78 4.55C2.86 4.45 2.95 4.36 3.05 4.28ZM21.22 4.55Q21.1 4.4 20.95 4.28C21.05 4.36 21.14 4.45 21.22 4.55ZM2.78 17.95Q2.9 18.1 3.05 18.22C2.95 18.14 2.86 18.05 2.78 17.95ZM20.95 18.22Q21.1 18.1 21.22 17.95C21.14 18.05 21.05 18.14 20.95 18.22Z", fill: "currentColor" }),
  Server: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M19.5 3.75C20.33 3.75 21 4.42 21 5.25V9.75C21 10.58 20.33 11.25 19.5 11.25H4.5C3.67 11.25 3 10.58 3 9.75V5.25C3 4.42 3.67 3.75 4.5 3.75ZM19.5 12.75C20.33 12.75 21 13.42 21 14.25V18.75C21 19.58 20.33 20.25 19.5 20.25H4.5C3.67 20.25 3 19.58 3 18.75V14.25C3 13.42 3.67 12.75 4.5 12.75ZM16.88 17.62C17.5 17.62 18 17.12 18 16.5C18 15.88 17.5 15.38 16.88 15.38C16.25 15.38 15.75 15.88 15.75 16.5C15.75 17.12 16.25 17.62 16.88 17.62ZM16.88 8.62C17.5 8.62 18 8.12 18 7.5C18 6.88 17.5 6.38 16.88 6.38C16.25 6.38 15.75 6.88 15.75 7.5C15.75 8.12 16.25 8.62 16.88 8.62Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M19.5 3.62Q21.12 3.62 21.12 5.25V9.75Q21.12 11.38 19.5 11.38H4.5Q3.83 11.38 3.35 10.9Q2.88 10.42 2.88 9.75L2.88 5.25Q2.88 3.62 4.5 3.62ZM19.5 12.62Q21.12 12.62 21.12 14.25V18.75Q21.12 20.38 19.5 20.38H4.5Q3.83 20.38 3.35 19.9Q2.88 19.42 2.88 18.75L2.88 14.25Q2.88 12.62 4.5 12.62ZM19.38 5.38H4.62V9.62H19.38V5.38ZM19.38 14.38H4.62V18.62H19.38V14.38ZM18.12 7.5Q18.12 8.75 16.88 8.75Q15.62 8.75 15.62 7.5Q15.62 6.25 16.88 6.25Q18.12 6.25 18.12 7.5ZM18.12 16.5Q18.12 17.75 16.88 17.75Q15.62 17.75 15.62 16.5Q15.62 15.25 16.88 15.25Q18.12 15.25 18.12 16.5Z", fill: "currentColor" }),
  Prohibited: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M22.12 12C22.12 17.59 17.59 22.12 12 22.12C6.41 22.12 1.88 17.59 1.88 12C1.88 6.41 6.41 1.88 12 1.88C17.59 1.88 22.12 6.41 22.12 12ZM20.25 12C20.25 7.44 16.56 3.75 12 3.75C7.44 3.75 3.75 7.44 3.75 12C3.75 16.56 7.44 20.25 12 20.25C16.55 20.24 20.24 16.55 20.25 12ZM5.25 12C5.25 10.47 5.77 8.98 6.73 7.79L16.21 17.27C14.19 18.89 11.41 19.21 9.07 18.08C6.73 16.96 5.25 14.59 5.25 12ZM18.75 12C18.75 13.53 18.23 15.02 17.27 16.21L7.79 6.73C9.81 5.11 12.59 4.79 14.93 5.92C17.27 7.04 18.75 9.41 18.75 12Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M12 2.12Q16.09 2.13 18.98 5.02Q21.87 7.91 21.88 12Q21.88 16.09 18.98 18.98Q16.09 21.88 12 21.88Q7.91 21.88 5.02 18.98Q2.13 16.09 2.13 12Q2.12 7.91 5.02 5.02Q7.91 2.13 12 2.12ZM3.88 12Q3.88 17.16 8.55 19.35Q13.17 21.51 17.09 18.33L5.67 6.91Q3.87 9.13 3.88 12ZM20.12 12Q20.12 6.84 15.45 4.65Q10.83 2.49 6.91 5.67L18.33 17.09Q20.13 14.87 20.12 12Z", fill: "currentColor" }),
  NoEntry: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M12 2.25C17.38 2.26 21.74 6.62 21.75 12C21.75 17.38 17.38 21.75 12 21.75C6.62 21.75 2.25 17.38 2.25 12C2.25 6.62 6.62 2.25 12 2.25ZM15.75 12.75C16.16 12.75 16.5 12.41 16.5 12C16.5 11.59 16.16 11.25 15.75 11.25H8.25C7.84 11.25 7.5 11.59 7.5 12C7.5 12.41 7.84 12.75 8.25 12.75Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M21.88 12Q21.88 16.09 18.98 18.98Q16.09 21.88 12 21.88Q7.91 21.88 5.02 18.98Q2.13 16.09 2.13 12Q2.12 7.91 5.02 5.02Q7.91 2.13 12 2.13Q16.09 2.13 18.98 5.02Q21.87 7.91 21.88 12ZM20.12 12V12Q20.12 8.63 17.75 6.25Q15.37 3.87 12 3.87Q8.63 3.88 6.25 6.25Q3.87 8.63 3.87 12Q3.88 15.37 6.25 17.75Q8.63 20.12 12 20.12Q15.36 20.12 17.74 17.74Q20.12 15.36 20.12 12ZM16.62 12Q16.62 12.88 15.75 12.88H8.25Q7.38 12.88 7.38 12Q7.38 11.12 8.25 11.12H15.75Q16.62 11.12 16.62 12Z", fill: "currentColor" }),
  Mic: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M7.5 12V6C7.5 3.51 9.51 1.5 12 1.5C14.49 1.5 16.5 3.51 16.5 6V12C16.5 14.49 14.49 16.5 12 16.5C9.51 16.5 7.5 14.49 7.5 12ZM19.5 12C19.5 15.85 16.58 19.07 12.75 19.46V22.5C12.75 22.91 12.41 23.25 12 23.25C11.59 23.25 11.25 22.91 11.25 22.5V19.46C7.42 19.07 4.5 15.85 4.5 12C4.5 11.59 4.84 11.25 5.25 11.25C5.66 11.25 6 11.59 6 12C6 15.31 8.69 18 12 18C15.31 18 18 15.31 18 12C18 11.59 18.34 11.25 18.75 11.25C19.16 11.25 19.5 11.59 19.5 12Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M12 16.62Q10.09 16.62 8.73 15.27Q7.38 13.91 7.38 12V6Q7.38 4.08 8.73 2.73Q10.08 1.38 12 1.38Q13.92 1.38 15.27 2.73Q16.62 4.08 16.62 6V12Q16.62 13.91 15.27 15.27Q13.91 16.62 12 16.62ZM9.12 6V12Q9.12 12.87 9.39 13.48C9.66 13.95 10.05 14.34 10.52 14.61Q11.13 14.88 12 14.88Q12.87 14.88 13.48 14.61C13.95 14.34 14.34 13.95 14.61 13.48Q14.88 12.87 14.88 12V6Q14.88 5.13 14.61 4.52C14.34 4.05 13.95 3.66 13.48 3.39Q12.87 3.12 12 3.12Q11.13 3.12 10.52 3.39C10.05 3.66 9.66 4.05 9.39 4.52Q9.12 5.13 9.12 6ZM11.12 19.57Q8.28 19.25 6.35 17.11Q4.38 14.94 4.38 12Q4.38 11.56 4.59 11.34Q4.81 11.12 5.25 11.12Q6.12 11.12 6.12 12Q6.12 14.43 7.85 16.15Q9.57 17.88 12 17.88Q14.43 17.88 16.15 16.15Q17.88 14.43 17.88 12Q17.88 11.12 18.75 11.12Q19.62 11.12 19.62 12Q19.62 14.94 17.65 17.11Q15.72 19.25 12.88 19.57V22.5Q12.88 23.38 12 23.38Q11.12 23.38 11.12 22.5V19.57Z", fill: "currentColor" }),
  MicMute: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M20 21.56C19.7 21.83 19.22 21.81 18.94 21.5L16.05 18.32C15.05 18.96 13.92 19.35 12.75 19.46V22.5C12.75 22.91 12.41 23.25 12 23.25C11.59 23.25 11.25 22.91 11.25 22.5V19.46C7.42 19.07 4.5 15.85 4.5 12C4.5 11.59 4.84 11.25 5.25 11.25C5.66 11.25 6 11.59 6 12C6 15.31 8.69 18 12 18C13.06 18 14.1 17.72 15.02 17.19L13.98 16.04C12.58 16.73 10.94 16.64 9.62 15.82C8.3 15 7.5 13.55 7.5 12V8.91L3.94 5C3.67 4.7 3.7 4.23 4 3.95C4.31 3.68 4.78 3.7 5.05 4L20.06 20.5C20.33 20.8 20.31 21.28 20 21.56ZM15.17 12.9 8.01 5.01C7.81 4.79 7.76 4.48 7.88 4.21C8.73 2.25 10.83 1.17 12.92 1.6C15 2.03 16.5 3.87 16.5 6V12C16.5 12.16 16.49 12.31 16.48 12.47C16.45 12.76 16.25 13.01 15.96 13.11C15.68 13.2 15.37 13.12 15.17 12.9ZM17.74 15.64C17.36 15.45 17.21 15.01 17.39 14.63C17.79 13.81 18 12.91 18 12C18 11.59 18.34 11.25 18.75 11.25C19.16 11.25 19.5 11.59 19.5 12C19.5 13.14 19.24 14.27 18.74 15.29C18.61 15.55 18.35 15.71 18.07 15.71C17.95 15.71 17.84 15.69 17.74 15.64Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M20.14 20.4Q20.14 20.41 20.15 20.41Q20.49 20.78 20.34 21.27Q20.19 21.76 19.69 21.86Q19.19 21.97 18.85 21.59L16.02 18.48Q14.57 19.39 12.88 19.57V22.5Q12.88 23.38 12 23.38Q11.12 23.38 11.12 22.5V19.57Q8.28 19.25 6.35 17.11Q4.38 14.94 4.38 12Q4.38 11.56 4.59 11.34Q4.81 11.12 5.25 11.12Q6.12 11.12 6.12 12Q6.13 14.43 7.85 16.15Q9.57 17.87 12 17.88Q13.51 17.88 14.82 17.15L13.95 16.2Q11.69 17.26 9.55 15.92Q7.37 14.57 7.38 12L7.38 8.96L3.85 5.09Q3.28 4.44 3.92 3.86Q4.56 3.28 5.15 3.91L20.14 20.4ZM9.36 4.85Q9.18 5.35 8.66 5.42Q8.13 5.49 7.83 5.05Q7.52 4.62 7.76 4.15Q9.26 0.71 12.94 1.48Q16.62 2.24 16.62 6V12Q16.62 12.24 16.6 12.48Q16.52 13.27 15.73 13.27Q15.68 13.27 15.64 13.27Q15.64 13.27 15.63 13.27Q14.76 13.17 14.86 12.3Q14.87 12.15 14.87 12V6Q14.86 3.67 12.58 3.19Q10.3 2.72 9.36 4.85ZM17.28 14.58Q17.88 13.36 17.88 12Q17.88 11.12 18.75 11.12Q19.62 11.12 19.62 12Q19.63 13.76 18.85 15.35Q18.61 15.84 18.07 15.84Q17.86 15.84 17.68 15.75Q16.9 15.36 17.28 14.58ZM12 14.88Q12.34 14.88 12.68 14.79L9.12 10.89V12Q9.12 12.87 9.39 13.48C9.66 13.95 10.05 14.34 10.52 14.61Q11.13 14.88 12 14.88ZM15.88 3.72Q15.55 3.11 15.02 2.67C15.36 2.98 15.65 3.33 15.88 3.72ZM10.55 1.74Q9.89 1.93 9.36 2.36C9.72 2.1 10.13 1.89 10.55 1.74Z", fill: "currentColor" }),
  VideoCamera: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M18 6.75V17.25C18 18.08 17.33 18.75 16.5 18.75H3C2.17 18.75 1.5 18.08 1.5 17.25V6.75C1.5 5.92 2.17 5.25 3 5.25H16.5C17.33 5.25 18 5.92 18 6.75ZM23.44 6.77C23.77 6.86 24 7.16 24 7.5V16.47C24 16.74 23.87 17 23.64 17.14C23.39 17.29 23.08 17.29 22.83 17.12L19.67 15.01C19.56 14.94 19.5 14.83 19.5 14.7V9.3C19.5 9.17 19.56 9.06 19.67 8.99L22.82 6.89C23 6.76 23.22 6.72 23.44 6.77Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M23.66 6.73Q24.12 6.98 24.12 7.5L24.12 16.5Q24.12 17.38 23.25 17.38Q22.99 17.38 22.77 17.23L19.62 15.14V17.25Q19.62 18.88 18 18.88H3Q1.38 18.88 1.38 17.25V6.75Q1.38 5.12 3 5.12H18Q19.62 5.12 19.62 6.75V8.87L22.76 6.78Q23.2 6.49 23.66 6.73ZM17.88 17.12V6.88H3.12V17.12H17.88ZM22.38 9.14 19.62 10.97V13.03L22.38 14.86V9.14Z", fill: "currentColor" }),
  VideoCameraMute: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M5.05 3.25 20.06 19.75C20.24 19.94 20.3 20.22 20.22 20.48C20.14 20.74 19.93 20.93 19.66 20.99C19.4 21.05 19.12 20.96 18.94 20.75L17.12 18.75H3C2.17 18.75 1.5 18.08 1.5 17.25V6.75C1.5 5.92 2.17 5.25 3 5.25H4.85L3.94 4.25C3.76 4.06 3.7 3.78 3.78 3.52C3.86 3.26 4.07 3.07 4.34 3.01C4.6 2.95 4.88 3.04 5.05 3.25ZM17.34 14.54 9.47 5.88C9.37 5.77 9.34 5.61 9.4 5.47C9.47 5.34 9.6 5.25 9.75 5.25H16.5C17.33 5.25 18 5.92 18 6.75V14.28C18 14.44 17.91 14.58 17.76 14.64C17.61 14.7 17.45 14.66 17.34 14.54ZM24 7.52V16.47C24 16.74 23.87 17 23.64 17.14C23.39 17.29 23.08 17.29 22.83 17.12L19.67 15.01C19.56 14.94 19.5 14.83 19.5 14.7V9.3C19.5 9.17 19.56 9.06 19.67 8.99L22.83 6.88C23.12 6.69 23.49 6.71 23.75 6.94C23.91 7.09 24 7.3 24 7.52Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M5.15 3.16 20.15 19.66Q20.49 20.03 20.34 20.52Q20.19 21.01 19.69 21.11Q19.19 21.22 18.85 20.84L17.07 18.88H3Q1.38 18.88 1.38 17.25V6.75Q1.38 5.12 3 5.12H4.57L3.85 4.34Q3.51 3.97 3.66 3.48Q3.81 2.99 4.31 2.89Q4.81 2.78 5.15 3.16L5.15 3.16ZM3.12 17.12H15.48L6.16 6.88H3.12V17.12ZM23.66 6.73Q24.12 6.98 24.12 7.5L24.12 16.5Q24.12 17.38 23.25 17.38Q22.99 17.38 22.77 17.23L19.62 15.13Q19.54 15.84 18.75 15.84Q17.88 15.84 17.88 14.97V6.88H10.6Q9.72 6.88 9.72 6Q9.72 5.12 10.6 5.12H18Q19.62 5.12 19.62 6.75V8.87L22.76 6.78Q23.2 6.49 23.66 6.73ZM22.38 9.14 19.62 10.97V13.03L22.38 14.86V9.14Z", fill: "currentColor" }),
  Hash: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M21 7.88C21.62 7.88 22.12 8.38 22.12 9C22.12 9.62 21.62 10.12 21 10.12H16.48L15.8 13.88H19.5C20.12 13.88 20.62 14.38 20.62 15C20.62 15.62 20.12 16.12 19.5 16.12H15.39L14.61 20.46C14.51 20.99 14.04 21.38 13.5 21.38C13.43 21.38 13.37 21.37 13.3 21.36C13 21.31 12.74 21.14 12.57 20.89C12.4 20.65 12.34 20.34 12.39 20.05L13.11 16.12H9.39L8.61 20.45C8.51 20.99 8.04 21.37 7.5 21.38C7.43 21.38 7.37 21.37 7.3 21.36C7 21.31 6.74 21.14 6.57 20.89C6.4 20.65 6.34 20.34 6.39 20.05L7.11 16.12H3C2.38 16.12 1.88 15.62 1.88 15C1.88 14.38 2.38 13.88 3 13.88H7.52L8.2 10.12H4.5C3.88 10.12 3.38 9.62 3.38 9C3.38 8.38 3.88 7.88 4.5 7.88H8.61L9.39 3.55C9.5 2.94 10.09 2.53 10.7 2.64C11.31 2.75 11.72 3.34 11.61 3.95L10.89 7.88H14.61L15.39 3.55C15.5 2.94 16.09 2.53 16.7 2.64C17.31 2.75 17.72 3.34 17.61 3.95L16.89 7.88ZM13.52 13.88 14.2 10.12H10.48L9.8 13.88Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M21 8.12Q21.88 8.12 21.88 9Q21.88 9.88 21 9.88H16.28L15.5 14.12H19.5Q20.38 14.12 20.38 15Q20.38 15.88 19.5 15.88H15.18L14.36 20.41Q14.23 21.12 13.5 21.12Q13.42 21.13 13.34 21.11Q12.48 20.95 12.64 20.09L13.41 15.88H9.18L8.36 20.41Q8.23 21.12 7.5 21.12Q7.42 21.13 7.34 21.11Q6.48 20.95 6.64 20.09L7.41 15.88H3Q2.12 15.88 2.12 15Q2.12 14.12 3 14.12H7.72L8.5 9.88H4.5Q3.62 9.88 3.62 9Q3.62 8.12 4.5 8.12H8.82L9.64 3.59Q9.81 2.75 10.65 2.9Q11.5 3.06 11.36 3.9L10.59 8.12H14.81L15.64 3.59Q15.81 2.75 16.65 2.9Q17.5 3.06 17.36 3.9L16.59 8.12ZM14.5 9.88H10.28L9.5 14.12H13.72L14.5 9.88Z", fill: "currentColor" }),
  HashLock: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M12.46 10.13Q12.71 11.77 14.6 11.77H18.75C18.58 11.96 18.33 12.07 18.06 12.07H14.18L13.59 15.29H16.77C17.3 15.29 17.74 15.73 17.74 16.26C17.74 16.79 17.3 17.23 16.77 17.23H13.24L12.56 20.95C12.48 21.41 12.08 21.75 11.61 21.75C11.55 21.75 11.49 21.74 11.44 21.73C11.18 21.68 10.96 21.54 10.81 21.33C10.67 21.12 10.61 20.85 10.66 20.6L11.27 17.23H8.08L7.4 20.95C7.32 21.41 6.92 21.74 6.45 21.74C6.39 21.74 6.33 21.74 6.28 21.73C6.02 21.68 5.8 21.54 5.65 21.33C5.51 21.12 5.45 20.85 5.5 20.6L6.11 17.23H2.58C2.05 17.23 1.61 16.79 1.61 16.26C1.61 15.73 2.05 15.29 2.58 15.29H6.46L7.05 12.07H3.87C3.34 12.07 2.9 11.63 2.9 11.1C2.9 10.57 3.34 10.13 3.87 10.13H7.4L8.08 6.41C8.17 5.89 8.68 5.54 9.2 5.63C9.73 5.73 10.08 6.23 9.98 6.76L9.37 10.13ZM22.6 3.03Q23.57 3.03 23.57 4V9.6Q23.57 10.57 22.6 10.57H14.6Q13.62 10.57 13.62 9.6V4Q13.62 3.03 14.6 3.03H16.03V2Q16.03 0.93 16.78 0.18Q17.53 -0.57 18.6 -0.57Q19.89 -0.57 20.53 0.07Q21.17 0.71 21.17 2V3.03ZM11.62 15.29 12.21 12.07H9.02L8.43 15.29ZM17.17 2V3.03H20.03V2Q20.03 1.41 19.61 0.99Q19.19 0.58 18.6 0.58Q17.89 0.58 17.53 0.93Q17.17 1.29 17.17 2Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M22.6 2.83Q23.77 2.83 23.77 4V9.6Q23.77 10.78 22.6 10.78H14.6Q13.43 10.78 13.43 9.6V4Q13.43 2.83 14.6 2.83H15.82V2Q15.82 -0.77 18.6 -0.77Q19.99 -0.77 20.68 -0.08Q21.38 0.61 21.38 2V2.83ZM12.29 10.33Q12.57 11.71 14 11.93L13.35 15.49H16.77Q17.54 15.49 17.54 16.26Q17.54 17.03 16.77 17.03H13.07L12.37 20.91Q12.25 21.54 11.61 21.55Q11.54 21.55 11.47 21.53Q10.71 21.39 10.85 20.64L11.51 17.03H7.91L7.21 20.91Q7.09 21.54 6.45 21.55Q6.38 21.55 6.31 21.53Q5.55 21.39 5.69 20.64L6.35 17.03H2.58Q1.81 17.03 1.81 16.26Q1.81 15.49 2.58 15.49H6.63L7.29 11.87H3.87Q3.1 11.87 3.1 11.1Q3.1 10.33 3.87 10.33H7.57L8.27 6.45Q8.42 5.7 9.17 5.84Q9.91 5.97 9.79 6.72L9.13 10.33ZM22.23 9.22V4.38H14.98V9.22ZM12.45 11.87H8.85L8.19 15.49H11.79ZM17.38 2V2.83H19.83V2Q19.83 0.78 18.6 0.78Q17.38 0.78 17.38 2Z", fill: "currentColor" }),
  HashGlobe: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M12.81 8.76Q13.26 9.55 13.95 10.25Q15.42 11.72 17.36 12.07H14.18L13.59 15.29H16.77C17.3 15.29 17.74 15.73 17.74 16.26C17.74 16.79 17.3 17.23 16.77 17.23H13.24L12.56 20.95C12.48 21.41 12.08 21.75 11.61 21.75C11.55 21.75 11.49 21.74 11.44 21.73C11.18 21.68 10.96 21.54 10.81 21.33C10.67 21.12 10.61 20.85 10.66 20.6L11.27 17.23H8.08L7.4 20.95C7.32 21.41 6.92 21.74 6.45 21.74C6.39 21.74 6.33 21.74 6.28 21.73C6.02 21.68 5.8 21.54 5.65 21.33C5.51 21.12 5.45 20.85 5.5 20.6L6.11 17.23H2.58C2.05 17.23 1.61 16.79 1.61 16.26C1.61 15.73 2.05 15.29 2.58 15.29H6.46L7.05 12.07H3.87C3.34 12.07 2.9 11.63 2.9 11.1C2.9 10.57 3.34 10.13 3.87 10.13H7.4L8.08 6.41C8.17 5.89 8.68 5.54 9.2 5.63C9.73 5.73 10.08 6.23 9.98 6.76L9.37 10.13H12.56ZM18.6 0.23Q20.83 0.23 22.4 1.8Q23.97 3.37 23.97 5.6Q23.97 7.83 22.4 9.4Q20.83 10.97 18.6 10.97Q16.37 10.98 14.8 9.4Q13.22 7.83 13.22 5.6Q13.22 3.37 14.8 1.8Q16.37 0.23 18.6 0.23ZM11.62 15.29 12.21 12.07H9.02L8.43 15.29ZM20 6.18H17.2Q17.36 8.22 18.6 9.59Q19.84 8.22 20 6.18ZM17.2 5.02H20Q19.84 2.98 18.6 1.61Q17.36 2.98 17.2 5.02ZM20.05 9.58Q22.46 8.78 22.79 6.18H21.15Q21.02 8.08 20.05 9.58ZM20.05 1.62Q21.02 3.13 21.15 5.02H22.79Q22.46 2.42 20.05 1.62Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M18.6 0.03Q20.91 0.03 22.54 1.66Q24.17 3.29 24.17 5.6Q24.17 7.91 22.54 9.54Q20.91 11.18 18.6 11.18Q16.29 11.18 14.66 9.54Q13.03 7.91 13.03 5.6Q13.02 3.29 14.66 1.66Q16.29 0.03 18.6 0.03ZM12.91 9.3Q13.29 9.88 13.81 10.39Q14.79 11.37 15.98 11.87H14.01L13.35 15.49H16.77Q17.54 15.49 17.54 16.26Q17.54 17.03 16.77 17.03H13.07L12.37 20.91Q12.25 21.54 11.61 21.55Q11.54 21.55 11.47 21.53Q10.71 21.39 10.85 20.64L11.51 17.03H7.91L7.21 20.91Q7.09 21.54 6.45 21.55Q6.38 21.55 6.31 21.53Q5.55 21.39 5.69 20.64L6.35 17.03H2.58Q1.81 17.03 1.81 16.26Q1.81 15.49 2.58 15.49H6.63L7.29 11.87H3.87Q3.1 11.87 3.1 11.1Q3.1 10.33 3.87 10.33H7.57L8.27 6.45Q8.42 5.7 9.17 5.84Q9.91 5.97 9.79 6.72L9.13 10.33H12.73ZM12.45 11.87H8.85L8.19 15.49H11.79ZM18.6 9.28Q18.8 9.02 18.97 8.75Q19.64 7.65 19.78 6.38H17.42Q17.62 8.05 18.6 9.28ZM18.6 1.92Q18.4 2.18 18.23 2.45Q17.56 3.55 17.42 4.82H19.78Q19.58 3.15 18.6 1.92ZM22.55 4.82Q22.2 2.92 20.53 2.06Q21.21 3.35 21.34 4.82ZM20.53 9.14Q22.2 8.28 22.55 6.38H21.34Q21.21 7.85 20.53 9.14ZM16.67 2.06Q15 2.92 14.65 4.82H15.86Q15.99 3.35 16.67 2.06ZM14.65 6.38Q15 8.28 16.67 9.14Q15.99 7.85 15.86 6.38Z", fill: "currentColor" }),
  HashSearch: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M12.9 8.26Q13.09 8.5 13.3 8.74Q13.92 9.45 14.56 9.94L14.53 10.13H14.83Q16.81 11.51 19 10.85C19.02 10.93 19.03 11.01 19.03 11.1C19.03 11.63 18.59 12.07 18.06 12.07H14.18L13.59 15.29H16.77C17.3 15.29 17.74 15.73 17.74 16.26C17.74 16.79 17.3 17.23 16.77 17.23H13.24L12.56 20.95C12.48 21.41 12.08 21.75 11.61 21.75C11.55 21.75 11.49 21.74 11.44 21.73C11.18 21.68 10.96 21.54 10.81 21.33C10.67 21.12 10.61 20.85 10.66 20.6L11.27 17.23H8.08L7.4 20.95C7.32 21.41 6.92 21.74 6.45 21.74C6.39 21.74 6.33 21.74 6.28 21.73C6.02 21.68 5.8 21.54 5.65 21.33C5.51 21.12 5.45 20.85 5.5 20.6L6.11 17.23H2.58C2.05 17.23 1.61 16.79 1.61 16.26C1.61 15.73 2.05 15.29 2.58 15.29H6.46L7.05 12.07H3.87C3.34 12.07 2.9 11.63 2.9 11.1C2.9 10.57 3.34 10.13 3.87 10.13H7.4L8.08 6.41C8.17 5.89 8.68 5.54 9.2 5.63C9.73 5.73 10.08 6.23 9.98 6.76L9.37 10.13H12.56ZM21.68 7.58 23.94 9.85Q23.95 9.85 23.95 9.85Q24.5 10.4 23.95 10.95Q23.72 11.18 23.4 11.18Q23.08 11.18 22.85 10.95L20.58 8.68Q17.1 11.26 14.2 7.95Q11.25 4.58 14.42 1.42Q17.58 -1.75 20.95 1.2Q24.26 4.1 21.68 7.58ZM14.57 4.8Q14.58 6.04 15.06 6.8C15.26 7.09 15.51 7.34 15.8 7.54Q16.56 8.02 17.8 8.02Q19.03 8.02 19.8 7.55C20.09 7.34 20.34 7.09 20.55 6.8Q21.03 6.03 21.03 4.8Q21.03 3.46 20.08 2.52Q19.14 1.58 17.8 1.58Q16.57 1.58 15.8 2.05C15.51 2.26 15.26 2.51 15.05 2.8Q14.58 3.57 14.57 4.8ZM11.62 15.29 12.21 12.07H9.02L8.43 15.29ZM18.66 0.27Q17.64 -0.01 16.63 0.34C17.3 0.17 17.99 0.14 18.66 0.27ZM22.37 5.37Q22.58 4.32 22.17 3.35C22.38 4 22.45 4.69 22.37 5.37ZM13.34 3.63Q12.99 4.64 13.27 5.66C13.14 4.99 13.17 4.3 13.34 3.63ZM16.35 9.17Q17.32 9.58 18.37 9.37C17.69 9.45 17 9.38 16.35 9.17Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M13.07 8.46Q13.18 8.6 13.3 8.74Q13.84 9.35 14.39 9.8L14.29 10.33H15.13Q16.89 11.41 18.82 10.9Q18.83 10.99 18.83 11.1Q18.83 11.87 18.06 11.87H14.01L13.35 15.49H16.77Q17.54 15.49 17.54 16.26Q17.54 17.03 16.77 17.03H13.07L12.37 20.91Q12.25 21.54 11.61 21.55Q11.54 21.55 11.47 21.53Q10.71 21.39 10.85 20.64L11.51 17.03H7.91L7.21 20.91Q7.09 21.54 6.45 21.55Q6.38 21.55 6.31 21.53Q5.55 21.39 5.69 20.64L6.35 17.03H2.58Q1.81 17.03 1.81 16.26Q1.81 15.49 2.58 15.49H6.63L7.29 11.87H3.87Q3.1 11.87 3.1 11.1Q3.1 10.33 3.87 10.33H7.57L8.27 6.45Q8.42 5.7 9.17 5.84Q9.91 5.97 9.79 6.72L9.13 10.33H12.73ZM21.68 7.58 23.94 9.85Q23.95 9.85 23.95 9.85Q24.5 10.4 23.95 10.95Q23.72 11.18 23.4 11.18Q23.08 11.18 22.85 10.95L20.58 8.68Q17.1 11.26 14.2 7.95Q11.25 4.58 14.42 1.42Q17.58 -1.75 20.95 1.2Q24.26 4.1 21.68 7.58ZM14.57 4.8Q14.58 6.04 15.06 6.8C15.26 7.09 15.51 7.34 15.8 7.54Q16.56 8.02 17.8 8.02Q19.03 8.02 19.8 7.55C20.09 7.34 20.34 7.09 20.55 6.8Q21.03 6.03 21.03 4.8Q21.03 3.46 20.08 2.52Q19.14 1.58 17.8 1.58Q16.57 1.58 15.8 2.05C15.51 2.26 15.26 2.51 15.05 2.8Q14.58 3.57 14.57 4.8ZM12.45 11.87H8.85L8.19 15.49H11.79ZM18.66 0.27Q17.64 -0.01 16.63 0.34C17.3 0.17 17.99 0.14 18.66 0.27ZM22.37 5.37Q22.58 4.32 22.17 3.35C22.38 4 22.45 4.69 22.37 5.37ZM13.34 3.63Q12.99 4.64 13.27 5.66C13.14 4.99 13.17 4.3 13.34 3.63ZM16.35 9.17Q17.32 9.58 18.37 9.37C17.69 9.45 17 9.38 16.35 9.17Z", fill: "currentColor" }),
  HashPlus: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M13.07 7.34Q13.52 7.57 14.2 7.57H14.99L14.53 10.13H16.63Q16.69 11.91 18.48 11.97C18.35 12.03 18.21 12.07 18.06 12.07H14.18L13.59 15.29H16.77C17.3 15.29 17.74 15.73 17.74 16.26C17.74 16.79 17.3 17.23 16.77 17.23H13.24L12.56 20.95C12.48 21.41 12.08 21.75 11.61 21.75C11.55 21.75 11.49 21.74 11.44 21.73C11.18 21.68 10.96 21.54 10.81 21.33C10.67 21.12 10.61 20.85 10.66 20.6L11.27 17.23H8.08L7.4 20.95C7.32 21.41 6.92 21.74 6.45 21.74C6.39 21.74 6.33 21.74 6.28 21.73C6.02 21.68 5.8 21.54 5.65 21.33C5.51 21.12 5.45 20.85 5.5 20.6L6.11 17.23H2.58C2.05 17.23 1.61 16.79 1.61 16.26C1.61 15.73 2.05 15.29 2.58 15.29H6.46L7.05 12.07H3.87C3.34 12.07 2.9 11.63 2.9 11.1C2.9 10.57 3.34 10.13 3.87 10.13H7.4L8.08 6.41C8.17 5.89 8.68 5.54 9.2 5.63C9.73 5.73 10.08 6.23 9.98 6.76L9.37 10.13H12.56ZM23.77 5.6Q23.77 6.38 23 6.38H19.38V10Q19.38 10.78 18.6 10.78Q17.83 10.78 17.83 10V6.38H14.2Q13.43 6.38 13.43 5.6Q13.43 4.82 14.2 4.82H17.83V1.2Q17.83 0.43 18.6 0.43Q19.38 0.43 19.38 1.2V4.82H23Q23.77 4.82 23.77 5.6ZM11.62 15.29 12.21 12.07H9.02L8.43 15.29Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M13.25 7.42Q13.65 7.57 14.2 7.57H14.79L14.29 10.33H16.64Q16.76 11.56 17.79 11.87H14.01L13.35 15.49H16.77Q17.54 15.49 17.54 16.26Q17.54 17.03 16.77 17.03H13.07L12.37 20.91Q12.25 21.54 11.61 21.55Q11.54 21.55 11.47 21.53Q10.71 21.39 10.85 20.64L11.51 17.03H7.91L7.21 20.91Q7.09 21.54 6.45 21.55Q6.38 21.55 6.31 21.53Q5.55 21.39 5.69 20.64L6.35 17.03H2.58Q1.81 17.03 1.81 16.26Q1.81 15.49 2.58 15.49H6.63L7.29 11.87H3.87Q3.1 11.87 3.1 11.1Q3.1 10.33 3.87 10.33H7.57L8.27 6.45Q8.42 5.7 9.17 5.84Q9.91 5.97 9.79 6.72L9.13 10.33H12.73ZM23.77 5.6Q23.77 6.38 23 6.38H19.38V10Q19.38 10.78 18.6 10.78Q17.83 10.78 17.83 10V6.38H14.2Q13.43 6.38 13.43 5.6Q13.43 4.82 14.2 4.82H17.83V1.2Q17.83 0.43 18.6 0.43Q19.38 0.43 19.38 1.2V4.82H23Q23.77 4.82 23.77 5.6ZM12.45 11.87H8.85L8.19 15.49H11.79Z", fill: "currentColor" }),
  Space: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M16.5 11.25C14.43 11.25 12.75 9.57 12.75 7.5C12.75 5.43 14.43 3.75 16.5 3.75C18.57 3.75 20.25 5.43 20.25 7.5C20.25 9.57 18.57 11.25 16.5 11.25ZM7.5 12.75C9.57 12.75 11.25 14.43 11.25 16.5C11.25 18.57 9.57 20.25 7.5 20.25C5.43 20.25 3.75 18.57 3.75 16.5C3.75 14.43 5.43 12.75 7.5 12.75ZM16.5 12.75C18.57 12.75 20.25 14.43 20.25 16.5C20.25 18.57 18.57 20.25 16.5 20.25C14.43 20.25 12.75 18.57 12.75 16.5C12.75 14.43 14.43 12.75 16.5 12.75ZM11.25 7.5C11.25 9.57 9.57 11.25 7.5 11.25C5.43 11.25 3.75 9.57 3.75 7.5C3.75 5.43 5.43 3.75 7.5 3.75C9.57 3.75 11.25 5.43 11.25 7.5Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M7.5 3.62Q11.38 3.62 11.38 7.5Q11.38 11.38 7.5 11.38Q3.62 11.38 3.62 7.5Q3.62 3.62 7.5 3.62ZM16.5 11.38Q12.62 11.38 12.62 7.5Q12.62 3.62 16.5 3.62Q20.38 3.62 20.38 7.5Q20.38 11.38 16.5 11.38ZM7.5 12.62Q11.38 12.62 11.38 16.5Q11.38 20.38 7.5 20.38Q3.62 20.38 3.62 16.5Q3.62 12.62 7.5 12.62ZM16.5 12.62Q20.38 12.62 20.38 16.5Q20.38 20.38 16.5 20.38Q12.62 20.38 12.62 16.5Q12.62 12.62 16.5 12.62ZM7.5 9.62Q8.43 9.62 8.95 9.22C9.05 9.14 9.14 9.05 9.22 8.95Q9.62 8.43 9.62 7.5Q9.62 6.57 9.22 6.05C9.14 5.95 9.05 5.86 8.95 5.78Q8.43 5.38 7.5 5.38Q6.57 5.38 6.05 5.78C5.95 5.86 5.86 5.95 5.78 6.05Q5.38 6.57 5.38 7.5Q5.38 8.43 5.78 8.95C5.86 9.05 5.95 9.14 6.05 9.22Q6.57 9.62 7.5 9.62ZM7.5 18.62Q8.43 18.62 8.95 18.22C9.05 18.14 9.14 18.05 9.22 17.95Q9.62 17.43 9.62 16.5Q9.62 15.62 9 15Q8.38 14.38 7.5 14.38Q6.57 14.38 6.05 14.78C5.95 14.86 5.86 14.95 5.78 15.05Q5.38 15.57 5.38 16.5Q5.38 17.43 5.78 17.95C5.86 18.05 5.95 18.14 6.05 18.22Q6.57 18.62 7.5 18.62ZM16.5 5.38Q15.62 5.38 15 6Q14.38 6.62 14.38 7.5Q14.38 8.43 14.78 8.95C14.86 9.05 14.95 9.14 15.05 9.22Q15.57 9.62 16.5 9.62Q17.43 9.62 17.95 9.22C18.05 9.14 18.14 9.05 18.22 8.95Q18.62 8.43 18.62 7.5Q18.62 6.57 18.22 6.05C18.14 5.95 18.05 5.86 17.95 5.78Q17.43 5.38 16.5 5.38ZM16.5 18.62Q17.43 18.62 17.95 18.22C18.05 18.14 18.14 18.05 18.22 17.95Q18.62 17.43 18.62 16.5Q18.62 15.62 18 15Q17.38 14.38 16.5 14.38Q15.62 14.38 15 15Q14.38 15.62 14.38 16.5Q14.38 17.43 14.78 17.95C14.86 18.05 14.95 18.14 15.05 18.22Q15.57 18.62 16.5 18.62ZM14.91 10.9C14.12 10.52 13.48 9.88 13.1 9.09Q13.56 10.44 14.91 10.9ZM10.9 14.91Q10.44 13.56 9.09 13.1C9.88 13.48 10.52 14.12 10.9 14.91ZM9.09 10.9Q10.44 10.44 10.9 9.09C10.52 9.88 9.88 10.52 9.09 10.9ZM14.91 13.1Q13.56 13.56 13.1 14.91C13.48 14.12 14.12 13.48 14.91 13.1ZM4.1 9.09Q4.56 10.44 5.91 10.9C5.12 10.52 4.48 9.88 4.1 9.09ZM10.9 5.91Q10.44 4.56 9.09 4.1C9.88 4.48 10.52 5.12 10.9 5.91ZM13.1 5.91C13.48 5.12 14.12 4.48 14.91 4.1Q13.56 4.56 13.1 5.91ZM5.91 13.1Q4.56 13.56 4.1 14.91C4.48 14.12 5.12 13.48 5.91 13.1ZM5.91 4.1Q4.56 4.56 4.1 5.91C4.48 5.12 5.12 4.48 5.91 4.1ZM19.9 14.91Q19.44 13.56 18.09 13.1C18.88 13.48 19.52 14.12 19.9 14.91ZM9.09 19.9Q10.44 19.44 10.9 18.09C10.52 18.88 9.88 19.52 9.09 19.9ZM13.1 18.09Q13.56 19.44 14.91 19.9C14.12 19.52 13.48 18.88 13.1 18.09ZM18.09 10.9Q19.44 10.44 19.9 9.09C19.52 9.88 18.88 10.52 18.09 10.9ZM4.1 18.09Q4.56 19.44 5.91 19.9C5.12 19.52 4.48 18.88 4.1 18.09ZM19.9 5.91Q19.44 4.56 18.09 4.1C18.88 4.48 19.52 5.12 19.9 5.91ZM18.09 19.9Q19.44 19.44 19.9 18.09C19.52 18.88 18.88 19.52 18.09 19.9Z", fill: "currentColor" }),
  SpaceLock: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M22.6 3.03Q23.57 3.03 23.57 4V9.6Q23.57 10.57 22.6 10.57H14.6Q13.62 10.57 13.62 9.6V4Q13.62 3.03 14.6 3.03H16.03V2Q16.03 0.93 16.78 0.18Q17.53 -0.57 18.6 -0.57Q19.89 -0.57 20.53 0.07Q21.17 0.71 21.17 2V3.03ZM9.68 9.81C9.68 11.59 8.23 13.03 6.45 13.03C4.67 13.03 3.22 11.59 3.22 9.81C3.22 8.03 4.67 6.59 6.45 6.59C8.23 6.59 9.68 8.03 9.68 9.81ZM6.45 14.32C8.23 14.32 9.68 15.77 9.68 17.55C9.68 19.33 8.23 20.77 6.45 20.77C4.67 20.77 3.22 19.33 3.22 17.55C3.22 15.77 4.67 14.32 6.45 14.32ZM14.19 14.32C15.97 14.32 17.42 15.77 17.42 17.55C17.42 19.33 15.97 20.77 14.19 20.77C12.41 20.77 10.97 19.33 10.97 17.55C10.97 15.77 12.41 14.32 14.19 14.32ZM17.17 2V3.03H20.03V2Q20.03 1.41 19.61 0.99Q19.19 0.58 18.6 0.58Q17.89 0.58 17.53 0.93Q17.17 1.29 17.17 2Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M22.6 2.83Q23.77 2.83 23.77 4V9.6Q23.77 10.78 22.6 10.78H14.6Q13.43 10.78 13.43 9.6V4Q13.43 2.83 14.6 2.83H15.82V2Q15.82 -0.77 18.6 -0.77Q19.99 -0.77 20.68 -0.08Q21.38 0.61 21.38 2V2.83ZM6.45 6.46Q9.8 6.46 9.8 9.81Q9.8 13.16 6.45 13.16Q3.1 13.16 3.1 9.81Q3.1 6.46 6.45 6.46ZM14.19 14.2Q17.54 14.2 17.54 17.55Q17.54 20.9 14.19 20.9Q10.84 20.9 10.84 17.55Q10.84 14.2 14.19 14.2ZM6.45 14.2Q9.8 14.2 9.8 17.55Q9.8 20.9 6.45 20.9Q3.1 20.9 3.1 17.55Q3.1 14.2 6.45 14.2ZM22.23 9.22V4.38H14.98V9.22ZM6.45 19.36Q8.26 19.36 8.26 17.55Q8.26 15.74 6.45 15.74Q4.64 15.74 4.64 17.55Q4.64 19.36 6.45 19.36ZM14.19 19.36Q16 19.36 16 17.55Q16 15.74 14.19 15.74Q12.38 15.74 12.38 17.55Q12.38 19.36 14.19 19.36ZM6.45 11.62Q8.26 11.62 8.26 9.81Q8.26 8 6.45 8Q4.64 8 4.64 9.81Q4.64 11.62 6.45 11.62ZM17.38 2V2.83H19.83V2Q19.83 0.78 18.6 0.78Q17.38 0.78 17.38 2ZM9.3 16.04Q8.92 15.08 7.96 14.7C8.53 15 9 15.47 9.3 16.04ZM15.7 20.4Q16.66 20.02 17.04 19.06C16.74 19.63 16.27 20.1 15.7 20.4ZM4.94 14.7Q3.98 15.08 3.6 16.04C3.9 15.47 4.37 15 4.94 14.7ZM12.68 14.7Q11.72 15.08 11.34 16.04C11.64 15.47 12.11 15 12.68 14.7ZM17.04 16.04Q16.66 15.08 15.7 14.7C16.27 15 16.74 15.47 17.04 16.04ZM7.96 12.66Q8.92 12.28 9.3 11.32C9 11.89 8.53 12.36 7.96 12.66ZM9.3 8.3Q8.92 7.34 7.96 6.96C8.53 7.26 9 7.73 9.3 8.3ZM3.6 11.32Q3.98 12.28 4.94 12.66C4.37 12.36 3.9 11.89 3.6 11.32ZM7.96 20.4Q8.92 20.02 9.3 19.06C9 19.63 8.53 20.1 7.96 20.4ZM4.94 6.96Q3.98 7.34 3.6 8.3C3.9 7.73 4.37 7.26 4.94 6.96ZM3.6 19.06Q3.98 20.02 4.94 20.4C4.37 20.1 3.9 19.63 3.6 19.06ZM11.34 19.06Q11.72 20.02 12.68 20.4C12.11 20.1 11.64 19.63 11.34 19.06Z", fill: "currentColor" }),
  SpaceGlobe: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M18.6 0.23Q20.83 0.23 22.4 1.8Q23.97 3.37 23.97 5.6Q23.97 7.83 22.4 9.4Q20.83 10.97 18.6 10.97Q16.37 10.98 14.8 9.4Q13.22 7.83 13.22 5.6Q13.22 3.37 14.8 1.8Q16.37 0.23 18.6 0.23ZM9.68 9.81C9.68 11.59 8.23 13.03 6.45 13.03C4.67 13.03 3.22 11.59 3.22 9.81C3.22 8.03 4.67 6.59 6.45 6.59C8.23 6.59 9.68 8.03 9.68 9.81ZM6.45 14.32C8.23 14.32 9.68 15.77 9.68 17.55C9.68 19.33 8.23 20.77 6.45 20.77C4.67 20.77 3.22 19.33 3.22 17.55C3.22 15.77 4.67 14.32 6.45 14.32ZM14.19 14.32C15.97 14.32 17.42 15.77 17.42 17.55C17.42 19.33 15.97 20.77 14.19 20.77C12.41 20.77 10.97 19.33 10.97 17.55C10.97 15.77 12.41 14.32 14.19 14.32ZM20 6.18H17.2Q17.36 8.22 18.6 9.59Q19.84 8.22 20 6.18ZM17.2 5.02H20Q19.84 2.98 18.6 1.61Q17.36 2.98 17.2 5.02ZM20.05 9.58Q22.46 8.78 22.79 6.18H21.15Q21.02 8.08 20.05 9.58ZM20.05 1.62Q21.02 3.13 21.15 5.02H22.79Q22.46 2.42 20.05 1.62Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M18.6 0.03Q20.91 0.03 22.54 1.66Q24.17 3.29 24.17 5.6Q24.17 7.91 22.54 9.54Q20.91 11.18 18.6 11.18Q16.29 11.18 14.66 9.54Q13.03 7.91 13.03 5.6Q13.02 3.29 14.66 1.66Q16.29 0.03 18.6 0.03ZM6.45 6.46Q9.8 6.46 9.8 9.81Q9.8 13.16 6.45 13.16Q3.1 13.16 3.1 9.81Q3.1 6.46 6.45 6.46ZM14.19 14.2Q17.54 14.2 17.54 17.55Q17.54 20.9 14.19 20.9Q10.84 20.9 10.84 17.55Q10.84 14.2 14.19 14.2ZM6.45 14.2Q9.8 14.2 9.8 17.55Q9.8 20.9 6.45 20.9Q3.1 20.9 3.1 17.55Q3.1 14.2 6.45 14.2ZM6.45 19.36Q8.26 19.36 8.26 17.55Q8.26 15.74 6.45 15.74Q4.64 15.74 4.64 17.55Q4.64 19.36 6.45 19.36ZM14.19 19.36Q16 19.36 16 17.55Q16 15.74 14.19 15.74Q12.38 15.74 12.38 17.55Q12.38 19.36 14.19 19.36ZM6.45 11.62Q8.26 11.62 8.26 9.81Q8.26 8 6.45 8Q4.64 8 4.64 9.81Q4.64 11.62 6.45 11.62ZM18.6 9.28Q18.8 9.02 18.97 8.75Q19.64 7.65 19.78 6.38H17.42Q17.62 8.05 18.6 9.28ZM18.6 1.92Q18.4 2.18 18.23 2.45Q17.56 3.55 17.42 4.82H19.78Q19.58 3.15 18.6 1.92ZM22.55 4.82Q22.2 2.92 20.53 2.06Q21.21 3.35 21.34 4.82ZM20.53 9.14Q22.2 8.28 22.55 6.38H21.34Q21.21 7.85 20.53 9.14ZM16.67 2.06Q15 2.92 14.65 4.82H15.86Q15.99 3.35 16.67 2.06ZM14.65 6.38Q15 8.28 16.67 9.14Q15.99 7.85 15.86 6.38ZM9.3 16.04Q8.92 15.08 7.96 14.7C8.53 15 9 15.47 9.3 16.04ZM15.7 20.4Q16.66 20.02 17.04 19.06C16.74 19.63 16.27 20.1 15.7 20.4ZM4.94 14.7Q3.98 15.08 3.6 16.04C3.9 15.47 4.37 15 4.94 14.7ZM12.68 14.7Q11.72 15.08 11.34 16.04C11.64 15.47 12.11 15 12.68 14.7ZM17.04 16.04Q16.66 15.08 15.7 14.7C16.27 15 16.74 15.47 17.04 16.04ZM7.96 12.66Q8.92 12.28 9.3 11.32C9 11.89 8.53 12.36 7.96 12.66ZM9.3 8.3Q8.92 7.34 7.96 6.96C8.53 7.26 9 7.73 9.3 8.3ZM3.6 11.32Q3.98 12.28 4.94 12.66C4.37 12.36 3.9 11.89 3.6 11.32ZM7.96 20.4Q8.92 20.02 9.3 19.06C9 19.63 8.53 20.1 7.96 20.4ZM4.94 6.96Q3.98 7.34 3.6 8.3C3.9 7.73 4.37 7.26 4.94 6.96ZM3.6 19.06Q3.98 20.02 4.94 20.4C4.37 20.1 3.9 19.63 3.6 19.06ZM11.34 19.06Q11.72 20.02 12.68 20.4C12.11 20.1 11.64 19.63 11.34 19.06Z", fill: "currentColor" }),
  SpaceSearch: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M21.68 7.58 23.94 9.85Q23.95 9.85 23.95 9.85Q24.5 10.4 23.95 10.95Q23.72 11.18 23.4 11.18Q23.08 11.18 22.85 10.95L20.58 8.68Q17.1 11.26 14.2 7.95Q11.25 4.58 14.42 1.42Q17.58 -1.75 20.95 1.2Q24.26 4.1 21.68 7.58ZM14.57 4.8Q14.58 6.04 15.06 6.8C15.26 7.09 15.51 7.34 15.8 7.54Q16.56 8.02 17.8 8.02Q19.03 8.02 19.8 7.55C20.09 7.34 20.34 7.09 20.55 6.8Q21.03 6.03 21.03 4.8Q21.03 3.46 20.08 2.52Q19.14 1.58 17.8 1.58Q16.57 1.58 15.8 2.05C15.51 2.26 15.26 2.51 15.05 2.8Q14.58 3.57 14.57 4.8ZM9.68 9.81C9.68 11.59 8.23 13.03 6.45 13.03C4.67 13.03 3.22 11.59 3.22 9.81C3.22 8.03 4.67 6.59 6.45 6.59C8.23 6.59 9.68 8.03 9.68 9.81ZM6.45 14.32C8.23 14.32 9.68 15.77 9.68 17.55C9.68 19.33 8.23 20.77 6.45 20.77C4.67 20.77 3.22 19.33 3.22 17.55C3.22 15.77 4.67 14.32 6.45 14.32ZM14.19 14.32C15.97 14.32 17.42 15.77 17.42 17.55C17.42 19.33 15.97 20.77 14.19 20.77C12.41 20.77 10.97 19.33 10.97 17.55C10.97 15.77 12.41 14.32 14.19 14.32ZM18.66 0.27Q17.64 -0.01 16.63 0.34C17.3 0.17 17.99 0.14 18.66 0.27ZM22.37 5.37Q22.58 4.32 22.17 3.35C22.38 4 22.45 4.69 22.37 5.37ZM13.34 3.63Q12.99 4.64 13.27 5.66C13.14 4.99 13.17 4.3 13.34 3.63ZM16.35 9.17Q17.32 9.58 18.37 9.37C17.69 9.45 17 9.38 16.35 9.17Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M21.68 7.58 23.94 9.85Q23.95 9.85 23.95 9.85Q24.5 10.4 23.95 10.95Q23.72 11.18 23.4 11.18Q23.08 11.18 22.85 10.95L20.58 8.68Q17.1 11.26 14.2 7.95Q11.25 4.58 14.42 1.42Q17.58 -1.75 20.95 1.2Q24.26 4.1 21.68 7.58ZM6.45 6.46Q9.8 6.46 9.8 9.81Q9.8 13.16 6.45 13.16Q3.1 13.16 3.1 9.81Q3.1 6.46 6.45 6.46ZM14.19 14.2Q17.54 14.2 17.54 17.55Q17.54 20.9 14.19 20.9Q10.84 20.9 10.84 17.55Q10.84 14.2 14.19 14.2ZM6.45 14.2Q9.8 14.2 9.8 17.55Q9.8 20.9 6.45 20.9Q3.1 20.9 3.1 17.55Q3.1 14.2 6.45 14.2ZM14.57 4.8Q14.58 6.04 15.06 6.8C15.26 7.09 15.51 7.34 15.8 7.54Q16.56 8.02 17.8 8.02Q19.03 8.02 19.8 7.55C20.09 7.34 20.34 7.09 20.55 6.8Q21.03 6.03 21.03 4.8Q21.03 3.46 20.08 2.52Q19.14 1.58 17.8 1.58Q16.57 1.58 15.8 2.05C15.51 2.26 15.26 2.51 15.05 2.8Q14.58 3.57 14.57 4.8ZM6.45 19.36Q8.26 19.36 8.26 17.55Q8.26 15.74 6.45 15.74Q4.64 15.74 4.64 17.55Q4.64 19.36 6.45 19.36ZM14.19 19.36Q16 19.36 16 17.55Q16 15.74 14.19 15.74Q12.38 15.74 12.38 17.55Q12.38 19.36 14.19 19.36ZM6.45 11.62Q8.26 11.62 8.26 9.81Q8.26 8 6.45 8Q4.64 8 4.64 9.81Q4.64 11.62 6.45 11.62ZM9.3 16.04Q8.92 15.08 7.96 14.7C8.53 15 9 15.47 9.3 16.04ZM15.7 20.4Q16.66 20.02 17.04 19.06C16.74 19.63 16.27 20.1 15.7 20.4ZM4.94 14.7Q3.98 15.08 3.6 16.04C3.9 15.47 4.37 15 4.94 14.7ZM12.68 14.7Q11.72 15.08 11.34 16.04C11.64 15.47 12.11 15 12.68 14.7ZM17.04 16.04Q16.66 15.08 15.7 14.7C16.27 15 16.74 15.47 17.04 16.04ZM7.96 12.66Q8.92 12.28 9.3 11.32C9 11.89 8.53 12.36 7.96 12.66ZM9.3 8.3Q8.92 7.34 7.96 6.96C8.53 7.26 9 7.73 9.3 8.3ZM3.6 11.32Q3.98 12.28 4.94 12.66C4.37 12.36 3.9 11.89 3.6 11.32ZM7.96 20.4Q8.92 20.02 9.3 19.06C9 19.63 8.53 20.1 7.96 20.4ZM4.94 6.96Q3.98 7.34 3.6 8.3C3.9 7.73 4.37 7.26 4.94 6.96ZM3.6 19.06Q3.98 20.02 4.94 20.4C4.37 20.1 3.9 19.63 3.6 19.06ZM11.34 19.06Q11.72 20.02 12.68 20.4C12.11 20.1 11.64 19.63 11.34 19.06ZM18.66 0.27Q17.64 -0.01 16.63 0.34C17.3 0.17 17.99 0.14 18.66 0.27ZM22.37 5.37Q22.58 4.32 22.17 3.35C22.38 4 22.45 4.69 22.37 5.37ZM13.34 3.63Q12.99 4.64 13.27 5.66C13.14 4.99 13.17 4.3 13.34 3.63ZM16.35 9.17Q17.32 9.58 18.37 9.37C17.69 9.45 17 9.38 16.35 9.17Z", fill: "currentColor" }),
  SpacePlus: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M9.68 9.81C9.68 11.59 8.23 13.03 6.45 13.03C4.67 13.03 3.22 11.59 3.22 9.81C3.22 8.03 4.67 6.59 6.45 6.59C8.23 6.59 9.68 8.03 9.68 9.81ZM6.45 14.32C8.23 14.32 9.68 15.77 9.68 17.55C9.68 19.33 8.23 20.77 6.45 20.77C4.67 20.77 3.22 19.33 3.22 17.55C3.22 15.77 4.67 14.32 6.45 14.32ZM14.19 14.32C15.97 14.32 17.42 15.77 17.42 17.55C17.42 19.33 15.97 20.77 14.19 20.77C12.41 20.77 10.97 19.33 10.97 17.55C10.97 15.77 12.41 14.32 14.19 14.32ZM23.77 5.6Q23.77 6.38 23 6.38H19.38V10Q19.38 10.78 18.6 10.78Q17.83 10.78 17.83 10V6.38H14.2Q13.43 6.38 13.43 5.6Q13.43 4.82 14.2 4.82H17.83V1.2Q17.83 0.43 18.6 0.43Q19.38 0.43 19.38 1.2V4.82H23Q23.77 4.82 23.77 5.6Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M6.45 6.46Q9.8 6.46 9.8 9.81Q9.8 13.16 6.45 13.16Q3.1 13.16 3.1 9.81Q3.1 6.46 6.45 6.46ZM14.19 14.2Q17.54 14.2 17.54 17.55Q17.54 20.9 14.19 20.9Q10.84 20.9 10.84 17.55Q10.84 14.2 14.19 14.2ZM6.45 14.2Q9.8 14.2 9.8 17.55Q9.8 20.9 6.45 20.9Q3.1 20.9 3.1 17.55Q3.1 14.2 6.45 14.2ZM23.77 5.6Q23.77 6.38 23 6.38H19.38V10Q19.38 10.78 18.6 10.78Q17.83 10.78 17.83 10V6.38H14.2Q13.43 6.38 13.43 5.6Q13.43 4.82 14.2 4.82H17.83V1.2Q17.83 0.43 18.6 0.43Q19.38 0.43 19.38 1.2V4.82H23Q23.77 4.82 23.77 5.6ZM6.45 19.36Q8.26 19.36 8.26 17.55Q8.26 15.74 6.45 15.74Q4.64 15.74 4.64 17.55Q4.64 19.36 6.45 19.36ZM14.19 19.36Q16 19.36 16 17.55Q16 15.74 14.19 15.74Q12.38 15.74 12.38 17.55Q12.38 19.36 14.19 19.36ZM6.45 11.62Q8.26 11.62 8.26 9.81Q8.26 8 6.45 8Q4.64 8 4.64 9.81Q4.64 11.62 6.45 11.62ZM9.3 16.04Q8.92 15.08 7.96 14.7C8.53 15 9 15.47 9.3 16.04ZM15.7 20.4Q16.66 20.02 17.04 19.06C16.74 19.63 16.27 20.1 15.7 20.4ZM4.94 14.7Q3.98 15.08 3.6 16.04C3.9 15.47 4.37 15 4.94 14.7ZM12.68 14.7Q11.72 15.08 11.34 16.04C11.64 15.47 12.11 15 12.68 14.7ZM17.04 16.04Q16.66 15.08 15.7 14.7C16.27 15 16.74 15.47 17.04 16.04ZM7.96 12.66Q8.92 12.28 9.3 11.32C9 11.89 8.53 12.36 7.96 12.66ZM9.3 8.3Q8.92 7.34 7.96 6.96C8.53 7.26 9 7.73 9.3 8.3ZM3.6 11.32Q3.98 12.28 4.94 12.66C4.37 12.36 3.9 11.89 3.6 11.32ZM7.96 20.4Q8.92 20.02 9.3 19.06C9 19.63 8.53 20.1 7.96 20.4ZM4.94 6.96Q3.98 7.34 3.6 8.3C3.9 7.73 4.37 7.26 4.94 6.96ZM3.6 19.06Q3.98 20.02 4.94 20.4C4.37 20.1 3.9 19.63 3.6 19.06ZM11.34 19.06Q11.72 20.02 12.68 20.4C12.11 20.1 11.64 19.63 11.34 19.06Z", fill: "currentColor" }),
  ChevronRight: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M17.3 12.8 9.8 20.3C9.36 20.74 8.64 20.74 8.2 20.3C7.76 19.86 7.76 19.14 8.2 18.7L14.91 12L8.2 5.3C7.76 4.86 7.76 4.14 8.2 3.7C8.64 3.26 9.36 3.26 9.8 3.7L17.3 11.2C17.51 11.41 17.63 11.7 17.63 12C17.63 12.3 17.51 12.59 17.3 12.8Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M17.12 12.62 9.62 20.12Q9 20.74 8.38 20.12Q8.12 19.86 8.12 19.5Q8.12 19.14 8.38 18.88L15.26 12L8.38 5.12Q7.76 4.5 8.38 3.88Q9 3.26 9.62 3.88L17.12 11.38Q17.38 11.64 17.38 12Q17.38 12.36 17.12 12.62Z", fill: "currentColor" }),
  ChevronLeft: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M15.8 18.7C16.24 19.14 16.24 19.86 15.8 20.3C15.36 20.74 14.64 20.74 14.2 20.3L6.7 12.8C6.49 12.59 6.37 12.3 6.37 12C6.37 11.7 6.49 11.42 6.7 11.2L14.2 3.7C14.64 3.26 15.36 3.26 15.8 3.7C16.24 4.14 16.24 4.86 15.8 5.3L9.09 12Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M15.62 18.88Q15.88 19.14 15.88 19.5Q15.88 19.86 15.62 20.12Q15 20.74 14.38 20.12L6.88 12.62Q6.62 12.36 6.62 12Q6.62 11.64 6.88 11.38L14.38 3.88Q15 3.26 15.62 3.88Q16.24 4.5 15.62 5.12L8.74 12Z", fill: "currentColor" }),
  ChevronTop: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M20.3 15.8C20.08 16.01 19.8 16.13 19.5 16.13C19.2 16.13 18.91 16.01 18.7 15.8L12 9.09L5.3 15.8C4.86 16.24 4.14 16.24 3.7 15.8C3.26 15.36 3.26 14.64 3.7 14.2L11.2 6.7C11.41 6.49 11.7 6.37 12 6.37C12.3 6.37 12.58 6.49 12.8 6.7L20.3 14.2C20.51 14.41 20.63 14.7 20.63 15C20.63 15.3 20.51 15.58 20.3 15.8Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M20.12 15.62 20.12 15.62Q19.86 15.88 19.5 15.88Q19.14 15.88 18.88 15.62L12 8.74L5.12 15.62Q4.5 16.24 3.88 15.62Q3.26 15 3.88 14.38L11.38 6.88Q11.64 6.62 12 6.62Q12.36 6.62 12.62 6.88L20.12 14.38Q20.38 14.64 20.38 15Q20.38 15.36 20.12 15.62Z", fill: "currentColor" }),
  ChevronBottom: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M20.3 9.8 12.8 17.3C12.58 17.51 12.3 17.63 12 17.63C11.7 17.63 11.41 17.51 11.2 17.3L3.7 9.8C3.26 9.36 3.26 8.64 3.7 8.2C4.14 7.76 4.86 7.76 5.3 8.2L12 14.91L18.7 8.2C19.14 7.76 19.86 7.76 20.3 8.2C20.74 8.64 20.74 9.35 20.3 9.8Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M20.12 9.62 12.62 17.12Q12.36 17.38 12 17.38Q11.64 17.38 11.38 17.12L3.88 9.62Q3.26 9 3.88 8.38Q4.5 7.76 5.12 8.38L12 15.26L18.88 8.38Q19.14 8.12 19.5 8.12Q19.86 8.12 20.12 8.38Q20.74 9 20.12 9.62Z", fill: "currentColor" }),
  Plus: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M21.38 12C21.38 12.62 20.87 13.12 20.25 13.12H13.12V20.25C13.12 20.87 12.62 21.38 12 21.38C11.38 21.38 10.88 20.87 10.88 20.25V13.12H3.75C3.13 13.12 2.62 12.62 2.62 12C2.62 11.38 3.13 10.88 3.75 10.88H10.88V3.75C10.88 3.13 11.38 2.62 12 2.62C12.62 2.62 13.12 3.13 13.12 3.75V10.88H20.25C20.87 10.88 21.38 11.38 21.38 12Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M21.12 12Q21.12 12.88 20.25 12.88H12.88V20.25Q12.88 21.12 12 21.12Q11.12 21.12 11.12 20.25V12.88H3.75Q2.88 12.88 2.88 12Q2.88 11.12 3.75 11.12H11.12V3.75Q11.12 2.88 12 2.88Q12.88 2.88 12.88 3.75V11.12H20.25Q21.12 11.12 21.12 12Z", fill: "currentColor" }),
  Minus: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M21.38 12C21.38 12.62 20.87 13.12 20.25 13.12H3.75C3.13 13.12 2.62 12.62 2.62 12C2.62 11.38 3.13 10.88 3.75 10.88H20.25C20.87 10.88 21.38 11.38 21.38 12Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M21.12 12Q21.12 12.88 20.25 12.88H3.75Q2.88 12.88 2.88 12Q2.88 11.12 3.75 11.12H20.25Q21.12 11.12 21.12 12Z", fill: "currentColor" }),
  Cross: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M19.55 17.95C19.99 18.39 19.99 19.11 19.55 19.55C19.11 19.99 18.39 19.99 17.95 19.55L12 13.59L6.05 19.55C5.61 19.99 4.89 19.99 4.45 19.55C4.01 19.11 4.01 18.39 4.45 17.95L10.41 12L4.45 6.05C4.01 5.61 4.01 4.89 4.45 4.45C4.89 4.01 5.61 4.01 6.05 4.45L12 10.41L17.95 4.45C18.39 4.01 19.11 4.01 19.55 4.45C19.99 4.89 19.99 5.6 19.55 6.05L13.59 12Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M19.37 18.13Q19.63 18.39 19.63 18.75Q19.63 19.11 19.37 19.37Q19.11 19.63 18.75 19.63Q18.39 19.63 18.13 19.37L12 13.24L5.87 19.37Q5.61 19.63 5.25 19.63Q4.89 19.63 4.63 19.37Q4.37 19.11 4.37 18.75Q4.37 18.39 4.63 18.13L10.76 12L4.63 5.87Q4.01 5.25 4.63 4.63Q5.25 4.01 5.87 4.63L12 10.76L18.13 4.63Q18.39 4.37 18.75 4.37Q19.11 4.37 19.37 4.63Q19.63 4.89 19.63 5.25Q19.63 5.61 19.37 5.87L13.24 12Z", fill: "currentColor" }),
  VerticalDots: () => /* @__PURE__ */ jsx("path", { d: "M10.5 5.62C10.5 4.8 11.17 4.12 12 4.12C12.83 4.12 13.5 4.8 13.5 5.62C13.5 6.45 12.83 7.12 12 7.12C11.17 7.12 10.5 6.45 10.5 5.62ZM12 10.5C12.83 10.5 13.5 11.17 13.5 12C13.5 12.83 12.83 13.5 12 13.5C11.17 13.5 10.5 12.83 10.5 12C10.5 11.17 11.17 10.5 12 10.5ZM12 16.88C12.83 16.88 13.5 17.55 13.5 18.38C13.5 19.2 12.83 19.88 12 19.88C11.17 19.88 10.5 19.2 10.5 18.38C10.5 17.55 11.17 16.88 12 16.88Z", fill: "currentColor" }),
  HorizontalDots: () => /* @__PURE__ */ jsx("path", { d: "M5.62 10.5C6.45 10.5 7.12 11.17 7.12 12C7.12 12.83 6.45 13.5 5.62 13.5C4.8 13.5 4.12 12.83 4.12 12C4.12 11.17 4.8 10.5 5.62 10.5ZM13.5 12C13.5 12.83 12.83 13.5 12 13.5C11.17 13.5 10.5 12.83 10.5 12C10.5 11.17 11.17 10.5 12 10.5C12.83 10.5 13.5 11.17 13.5 12ZM18.38 10.5C19.2 10.5 19.88 11.17 19.88 12C19.88 12.83 19.2 13.5 18.38 13.5C17.55 13.5 16.88 12.83 16.88 12C16.88 11.17 17.55 10.5 18.38 10.5Z", fill: "currentColor" }),
  Check: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M21.8 7.55 9.8 19.55C9.58 19.76 9.3 19.88 9 19.88C8.7 19.88 8.41 19.76 8.2 19.55L2.95 14.3C2.51 13.86 2.51 13.14 2.95 12.7C3.39 12.26 4.11 12.26 4.55 12.7L9 17.16L20.2 5.95C20.64 5.51 21.36 5.51 21.8 5.95C22.24 6.39 22.24 7.11 21.8 7.55Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M21.62 7.37 9.62 19.37Q9.36 19.63 9 19.63Q8.64 19.63 8.38 19.37L3.13 14.12Q2.51 13.5 3.13 12.88Q3.75 12.26 4.37 12.88L9 17.51L20.38 6.13Q20.64 5.87 21 5.87Q21.36 5.87 21.62 6.13Q21.88 6.39 21.88 6.75Q21.88 7.11 21.62 7.37Z", fill: "currentColor" }),
  CheckTwice: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M14.29 8.3 5.89 16.55C5.45 16.98 4.75 16.98 4.31 16.55L0.71 13.02C0.27 12.58 0.26 11.87 0.7 11.43C1.13 10.98 1.84 10.98 2.29 11.41L5.1 14.17L12.71 6.7C13.16 6.26 13.87 6.27 14.3 6.71C14.74 7.15 14.73 7.87 14.29 8.3ZM23.3 6.71V6.71C23.74 7.15 23.73 7.87 23.29 8.3L14.89 16.55C14.45 16.98 13.75 16.98 13.31 16.55L11.78 15.05C11.34 14.62 11.33 13.9 11.77 13.46C12.21 13.02 12.92 13.01 13.36 13.45L14.1 14.17L21.71 6.69C21.92 6.48 22.21 6.37 22.51 6.37C22.81 6.37 23.09 6.5 23.3 6.71Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M5.1 14.52 12.89 6.88Q13.2 6.57 13.51 6.57Q13.82 6.57 14.13 6.89Q14.38 7.15 14.38 7.51Q14.37 7.87 14.11 8.12Q14.11 8.13 14.1 8.13L5.71 16.37Q5.1 16.98 4.49 16.37L0.89 12.84Q0.57 12.53 0.57 12.22Q0.57 11.91 0.88 11.6Q1.49 10.98 2.11 11.59L5.1 14.52ZM23.38 7.51Q23.37 7.87 23.11 8.12L14.71 16.37Q14.1 16.98 13.49 16.37L11.2 14.12Q10.57 13.51 11.18 12.89Q11.8 12.26 12.42 12.88L14.1 14.52L21.89 6.88Q22.15 6.62 22.51 6.62Q22.87 6.63 23.12 6.89L23.12 6.89Q23.38 7.15 23.38 7.51Z", fill: "currentColor" }),
  Download: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M21.38 13.5V19.5C21.38 20.12 20.87 20.62 20.25 20.62H3.75C3.13 20.62 2.62 20.12 2.62 19.5V13.5C2.62 12.88 3.13 12.38 3.75 12.38C4.37 12.38 4.88 12.88 4.88 13.5V18.38H19.12V13.5C19.12 12.88 19.63 12.38 20.25 12.38C20.87 12.38 21.38 12.88 21.38 13.5ZM11.2 14.3 7.45 10.55C7.01 10.11 7.01 9.39 7.45 8.95C7.89 8.51 8.61 8.51 9.05 8.95L10.88 10.78V3C10.88 2.38 11.38 1.88 12 1.88C12.62 1.88 13.12 2.38 13.12 3V10.78L14.95 8.95C15.39 8.51 16.11 8.51 16.55 8.95C16.99 9.39 16.99 10.11 16.55 10.55L12.8 14.3C12.59 14.51 12.3 14.63 12 14.63C11.7 14.63 11.42 14.51 11.2 14.3Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M21.12 13.5V19.5Q21.12 20.38 20.25 20.38H3.75Q2.88 20.38 2.88 19.5V13.5Q2.88 12.62 3.75 12.62Q4.62 12.62 4.62 13.5V18.62H19.38V13.5Q19.38 12.62 20.25 12.62Q21.12 12.62 21.12 13.5ZM11.38 14.12 7.63 10.37Q7.01 9.75 7.63 9.13Q8.25 8.51 8.87 9.13L11.12 11.39V3Q11.12 2.12 12 2.12Q12.88 2.12 12.88 3V11.39L15.13 9.13Q15.75 8.51 16.37 9.13Q16.99 9.75 16.37 10.37L12.62 14.12Q12.36 14.38 12 14.38Q11.64 14.38 11.38 14.12Z", fill: "currentColor" }),
  External: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M17.25 12C17.87 12 18.38 12.5 18.38 13.12V19.5C18.38 20.54 17.54 21.38 16.5 21.38H4.5C3.46 21.38 2.62 20.54 2.62 19.5V7.5C2.62 6.46 3.46 5.62 4.5 5.62H10.88C11.5 5.62 12 6.13 12 6.75C12 7.37 11.5 7.88 10.88 7.88H4.88V19.12H16.12V13.12C16.12 12.5 16.63 12 17.25 12ZM21.38 9.75C21.38 10.37 20.87 10.88 20.25 10.88C19.63 10.88 19.12 10.37 19.12 9.75V6.47L13.55 12.05C13.11 12.49 12.39 12.49 11.95 12.05C11.51 11.61 11.51 10.89 11.95 10.45L17.53 4.88H14.25C13.63 4.88 13.12 4.37 13.12 3.75C13.12 3.13 13.63 2.62 14.25 2.62H20.25C20.87 2.62 21.38 3.13 21.38 3.75Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M17.25 11.88Q18.12 11.88 18.12 12.75V19.5Q18.12 21.12 16.5 21.12H4.5Q3.83 21.12 3.35 20.65Q2.88 20.17 2.88 19.5L2.88 7.5Q2.88 5.88 4.5 5.88H11.25Q12.12 5.88 12.12 6.75Q12.12 7.62 11.25 7.62H4.62V19.38H16.38V12.75Q16.38 11.88 17.25 11.88ZM21.12 9.75Q21.12 10.62 20.25 10.62Q19.38 10.62 19.38 9.75V5.86L13.37 11.87Q12.75 12.49 12.13 11.87Q11.51 11.25 12.13 10.63L18.14 4.62H14.25Q13.38 4.62 13.38 3.75Q13.38 2.88 14.25 2.88H20.25Q21.12 2.88 21.12 3.75Z", fill: "currentColor" }),
  Clock: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M12 2.25C17.38 2.26 21.74 6.62 21.75 12C21.75 17.38 17.38 21.75 12 21.75C6.62 21.75 2.25 17.38 2.25 12C2.25 6.62 6.62 2.25 12 2.25ZM17.25 12.75C17.66 12.75 18 12.41 18 12C18 11.59 17.66 11.25 17.25 11.25H12.75V6.75C12.75 6.34 12.41 6 12 6C11.59 6 11.25 6.34 11.25 6.75V12C11.25 12.41 11.59 12.75 12 12.75Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M12 2.12Q16.09 2.13 18.98 5.02Q21.87 7.91 21.88 12Q21.88 16.09 18.98 18.98Q16.09 21.88 12 21.88Q7.91 21.88 5.02 18.98Q2.13 16.09 2.13 12Q2.12 7.91 5.02 5.02Q7.91 2.13 12 2.12ZM12 20.12H12Q15.36 20.12 17.74 17.74Q20.12 15.36 20.12 12Q20.12 8.63 17.75 6.25Q15.37 3.87 12 3.87Q8.63 3.88 6.25 6.25Q3.87 8.63 3.87 12Q3.88 15.37 6.25 17.75Q8.63 20.12 12 20.12ZM18.12 12Q18.12 12.88 17.25 12.88H12Q11.12 12.88 11.12 12V6.75Q11.12 5.88 12 5.88Q12.88 5.88 12.88 6.75V11.12H17.25Q18.12 11.12 18.12 12Z", fill: "currentColor" }),
  RecentClock: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M12 2.62C16.21 2.62 19.9 5.43 21.03 9.49C22.16 13.54 20.45 17.85 16.84 20.03C13.24 22.2 8.63 21.71 5.57 18.82C5.11 18.39 5.09 17.68 5.52 17.23C5.95 16.77 6.66 16.75 7.11 17.18C9.95 19.86 14.43 19.76 17.14 16.94C19.84 14.12 19.78 9.65 16.99 6.91C14.2 4.18 9.73 4.2 6.96 6.96C6.41 7.52 5.91 8.06 5.42 8.62H6.75C7.37 8.62 7.88 9.13 7.88 9.75C7.88 10.37 7.37 10.88 6.75 10.88H3C2.38 10.88 1.88 10.37 1.88 9.75V6C1.88 5.38 2.38 4.88 3 4.88C3.62 4.88 4.12 5.38 4.12 6V6.69C4.52 6.25 4.93 5.82 5.37 5.38C7.12 3.61 9.51 2.62 12 2.62ZM13.12 7.5V11.36L16.33 13.29C16.68 13.49 16.9 13.87 16.89 14.27C16.89 14.68 16.66 15.05 16.31 15.25C15.95 15.44 15.52 15.43 15.17 15.21L11.42 12.96C11.08 12.76 10.88 12.4 10.88 12V7.5C10.88 6.88 11.38 6.38 12 6.38C12.62 6.38 13.12 6.88 13.12 7.5Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M20.79 9.56Q22.64 16.23 16.71 19.81Q10.77 23.39 5.73 18.64Q5.09 18.03 5.7 17.4Q6.3 16.76 6.93 17.36Q9.14 19.45 12.17 19.37Q15.21 19.3 17.31 17.11Q19.41 14.93 19.37 11.89Q19.33 8.86 17.16 6.73Q14.99 4.61 11.96 4.62Q8.93 4.64 6.78 6.78Q5.85 7.73 4.86 8.88H6.75Q7.62 8.88 7.62 9.75Q7.62 10.62 6.75 10.62H3Q2.12 10.62 2.12 9.75V6Q2.12 5.12 3 5.12Q3.88 5.12 3.88 6V7.35Q4.69 6.41 5.54 5.55Q8.21 2.87 12 2.88L12 2.88Q18.93 2.88 20.79 9.56ZM12.88 7.5V11.5L16.2 13.5Q16.51 13.69 16.6 14.04Q16.69 14.39 16.5 14.7Q16.31 15.01 15.96 15.1Q15.61 15.19 15.3 15L11.55 12.75Q11.12 12.5 11.12 12V7.5Q11.12 6.62 12 6.62Q12.88 6.62 12.88 7.5ZM8.34 20.22Q10.97 21.59 13.83 20.81C11.98 21.2 10.06 20.99 8.34 20.22ZM18.93 17.73Q20.96 15.56 20.97 12.6C20.85 14.48 20.13 16.28 18.93 17.73ZM19.38 6.85Q17.83 4.32 14.98 3.51C16.76 4.14 18.3 5.31 19.38 6.85Z", fill: "currentColor" }),
  Power: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M17.11 4.31C19.82 6.07 21.38 8.88 21.38 12C21.38 17.18 17.18 21.38 12 21.38C6.82 21.38 2.62 17.18 2.62 12C2.62 8.88 4.18 6.07 6.89 4.31C7.4 4.02 8.06 4.18 8.38 4.68C8.71 5.17 8.59 5.84 8.11 6.19C6.06 7.53 4.88 9.66 4.88 12C4.88 15.94 8.06 19.12 12 19.12C15.94 19.12 19.12 15.94 19.12 12C19.12 9.66 17.94 7.53 15.89 6.2C15.38 5.85 15.25 5.17 15.58 4.66C15.91 4.15 16.59 3.99 17.11 4.31ZM10.88 12V4.5C10.88 3.88 11.38 3.38 12 3.38C12.62 3.38 13.12 3.88 13.12 4.5V12C13.12 12.62 12.62 13.12 12 13.12C11.38 13.12 10.88 12.62 10.88 12Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M16.98 4.52Q21.12 7.22 21.12 12Q21.12 15.78 18.45 18.45Q15.78 21.12 12 21.12Q8.22 21.12 5.55 18.45Q2.87 15.78 2.87 12Q2.88 7.22 7.02 4.52Q7.75 4.06 8.22 4.78Q8.7 5.5 7.98 5.98Q4.62 8.17 4.62 12Q4.62 15.05 6.79 17.21Q8.95 19.38 12 19.38Q15.05 19.38 17.21 17.21Q19.38 15.05 19.38 12Q19.38 8.17 16.02 5.98Q15.3 5.5 15.78 4.78Q16.25 4.06 16.98 4.52ZM11.12 12V4.5Q11.12 3.62 12 3.62Q12.88 3.62 12.88 4.5V12Q12.88 12.88 12 12.88Q11.12 12.88 11.12 12Z", fill: "currentColor" }),
  ReplyArrow: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M22.12 18.75C22.12 19.37 21.62 19.88 21 19.88C20.38 19.88 19.88 19.37 19.88 18.75C19.87 14.4 16.35 10.88 12 10.88H5.72L8.3 13.45C8.74 13.89 8.74 14.61 8.3 15.05C7.86 15.49 7.15 15.49 6.7 15.05L2.2 10.55C1.99 10.34 1.87 10.05 1.87 9.75C1.87 9.45 1.99 9.17 2.2 8.95L6.7 4.45C7.15 4.01 7.86 4.01 8.3 4.45C8.74 4.89 8.74 5.61 8.3 6.05L5.72 8.62H12C17.59 8.63 22.12 13.16 22.12 18.75Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M21.88 18.75Q21.88 19.62 21 19.62Q20.12 19.62 20.12 18.75Q20.12 15.39 17.74 13.01Q15.36 10.63 12 10.63L5.11 10.62L8.12 13.63Q8.74 14.25 8.12 14.87Q7.5 15.49 6.88 14.87L2.38 10.37Q2.12 10.11 2.12 9.75Q2.12 9.39 2.38 9.13L6.88 4.63Q7.5 4.01 8.12 4.63Q8.74 5.25 8.12 5.87L5.11 8.88H12Q16.09 8.88 18.98 11.77Q21.87 14.66 21.88 18.75Z", fill: "currentColor" }),
  ArrowGoRight: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M18.75 2.62C19.37 2.62 19.88 3.13 19.88 3.75V20.25C19.88 20.87 19.37 21.38 18.75 21.38H12.75C12.13 21.38 11.62 20.87 11.62 20.25C11.62 19.63 12.13 19.12 12.75 19.12H17.62V4.88H12.75C12.13 4.88 11.62 4.37 11.62 3.75C11.62 3.13 12.13 2.62 12.75 2.62ZM13.55 12.8 9.8 16.55C9.36 16.99 8.64 16.99 8.2 16.55C7.76 16.11 7.76 15.39 8.2 14.95L10.03 13.12H2.25C1.63 13.12 1.12 12.62 1.12 12C1.12 11.38 1.63 10.88 2.25 10.88H10.03L8.2 9.05C7.76 8.61 7.76 7.89 8.2 7.45C8.64 7.01 9.36 7.01 9.8 7.45L13.55 11.2C13.76 11.41 13.88 11.7 13.88 12C13.88 12.3 13.76 12.59 13.55 12.8Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M18.75 2.88Q19.62 2.88 19.62 3.75V20.25Q19.62 21.12 18.75 21.12H12.75Q11.88 21.12 11.88 20.25Q11.88 19.38 12.75 19.38H17.88V4.62H12.75Q11.88 4.62 11.88 3.75Q11.88 2.88 12.75 2.88ZM13.37 12.62 9.62 16.37Q9 16.99 8.38 16.37Q7.76 15.75 8.38 15.13L10.64 12.88H2.25Q1.89 12.88 1.63 12.62Q1.38 12.36 1.38 12Q1.38 11.56 1.59 11.34Q1.81 11.12 2.25 11.12H10.64L8.38 8.87Q7.76 8.25 8.38 7.63Q9 7.01 9.62 7.63L13.37 11.38Q13.63 11.64 13.63 12Q13.63 12.36 13.37 12.62Z", fill: "currentColor" }),
  ArrowGoRightPlus: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M19.49 2.26C20.02 2.26 20.45 2.69 20.45 3.22V17.42C20.45 17.95 20.02 18.38 19.49 18.38H14.32C13.79 18.38 13.36 17.95 13.36 17.42C13.36 16.88 13.79 16.45 14.32 16.45H18.52V4.19H14.32C13.79 4.19 13.36 3.76 13.36 3.22C13.36 2.69 13.79 2.26 14.32 2.26ZM15.01 11 11.78 14.23C11.41 14.61 10.79 14.61 10.41 14.23C10.04 13.85 10.04 13.24 10.41 12.86L11.99 11.29H5.3C4.76 11.29 4.33 10.85 4.33 10.32C4.33 9.79 4.76 9.35 5.3 9.35H11.99L10.42 7.78C10.04 7.4 10.04 6.79 10.42 6.41C10.79 6.03 11.41 6.03 11.79 6.41L15.01 9.63C15.19 9.82 15.3 10.06 15.29 10.32C15.29 10.58 15.19 10.82 15.01 11ZM10.78 18.6Q10.78 19.38 10 19.38H6.38V23Q6.38 23.77 5.6 23.77Q4.82 23.77 4.82 23V19.38H1.2Q0.43 19.38 0.43 18.6Q0.43 17.83 1.2 17.83H4.82V14.2Q4.82 13.43 5.6 13.43Q6.38 13.43 6.38 14.2V17.83H10Q10.78 17.83 10.78 18.6Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M19.49 2.45Q20.25 2.45 20.25 3.22V17.42Q20.25 18.18 19.49 18.18H14.32Q13.56 18.18 13.56 17.41Q13.56 16.65 14.32 16.65H18.72V3.99H14.32Q13.56 3.99 13.56 3.22Q13.56 2.45 14.32 2.45ZM10.78 18.6Q10.78 19.38 10 19.38H6.38V23Q6.38 23.77 5.6 23.77Q4.82 23.77 4.82 23V19.38H1.2Q0.43 19.38 0.43 18.6Q0.43 17.83 1.2 17.83H4.82V14.2Q4.82 13.43 5.6 13.43Q6.38 13.43 6.38 14.2V17.83H10Q10.78 17.83 10.78 18.6ZM14.87 10.86 11.64 14.09Q11.1 14.63 10.56 14.09Q10.33 13.86 10.33 13.55Q10.33 13.23 10.56 13L12.47 11.09H5.3Q4.53 11.09 4.53 10.32Q4.53 9.55 5.3 9.55H12.47L10.56 7.64Q10.33 7.41 10.33 7.1Q10.33 6.78 10.56 6.55Q11.1 6.01 11.64 6.55L14.87 9.78Q15.1 10 15.1 10.32Q15.1 10.64 14.87 10.86Z", fill: "currentColor" }),
  ArrowGoRightCross: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M19.49 2.26C20.02 2.26 20.45 2.69 20.45 3.22V17.42C20.45 17.95 20.02 18.38 19.49 18.38H14.32C13.79 18.38 13.36 17.95 13.36 17.42C13.36 16.88 13.79 16.45 14.32 16.45H18.52V4.19H14.32C13.79 4.19 13.36 3.76 13.36 3.22C13.36 2.69 13.79 2.26 14.32 2.26ZM15.01 11 11.78 14.23C11.6 14.41 11.36 14.51 11.12 14.51Q11 14 10.6 13.6Q10.4 13.4 10.17 13.27C10.21 13.12 10.29 12.98 10.41 12.86L11.99 11.29H5.3C4.76 11.29 4.33 10.85 4.33 10.32C4.33 9.79 4.76 9.35 5.3 9.35H11.99L10.42 7.78C10.04 7.4 10.04 6.79 10.42 6.41C10.79 6.03 11.41 6.03 11.79 6.41L15.01 9.63C15.19 9.82 15.3 10.06 15.29 10.32C15.29 10.58 15.19 10.82 15.01 11ZM9.75 21.65Q9.98 21.88 9.98 22.2Q9.98 22.52 9.75 22.75Q9.52 22.98 9.2 22.98Q8.88 22.98 8.65 22.75L5.6 19.7L2.55 22.75Q2 23.3 1.45 22.75Q0.9 22.2 1.45 21.65L4.5 18.6L1.45 15.55Q1.18 15.27 1.18 15Q1.18 14.73 1.45 14.45Q1.68 14.22 2 14.22Q2.32 14.22 2.55 14.45L5.6 17.5L8.65 14.45Q8.88 14.22 9.2 14.22Q9.52 14.22 9.75 14.45Q9.98 14.68 9.98 15Q9.98 15.32 9.75 15.55L6.7 18.6Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M19.49 2.45Q20.25 2.45 20.25 3.22V17.42Q20.25 18.18 19.49 18.18H14.32Q13.56 18.18 13.56 17.41Q13.56 16.65 14.32 16.65H18.72V3.99H14.32Q13.56 3.99 13.56 3.22Q13.56 2.45 14.32 2.45ZM9.75 21.65Q9.98 21.88 9.98 22.2Q9.98 22.52 9.75 22.75Q9.52 22.98 9.2 22.98Q8.88 22.98 8.65 22.75L5.6 19.7L2.55 22.75Q2 23.3 1.45 22.75Q0.9 22.2 1.45 21.65L4.5 18.6L1.45 15.55Q1.18 15.27 1.18 15Q1.18 14.73 1.45 14.45Q1.68 14.22 2 14.22Q2.32 14.22 2.55 14.45L5.6 17.5L8.65 14.45Q8.88 14.22 9.2 14.22Q9.52 14.22 9.75 14.45Q9.98 14.68 9.98 15Q9.98 15.32 9.75 15.55L6.7 18.6ZM14.87 10.86 11.64 14.09Q11.36 14.37 11.08 14.36Q10.94 13.94 10.6 13.6Q10.48 13.48 10.35 13.38Q10.39 13.17 10.56 13L12.47 11.09H5.3Q4.53 11.09 4.53 10.32Q4.53 9.55 5.3 9.55H12.47L10.56 7.64Q10.33 7.41 10.33 7.1Q10.33 6.78 10.56 6.55Q11.1 6.01 11.64 6.55L14.87 9.78Q15.1 10 15.1 10.32Q15.1 10.64 14.87 10.86Z", fill: "currentColor" }),
  ArrowGoLeft: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M12.38 20.25C12.38 20.87 12.88 21.38 13.5 21.38H19.5C20.12 21.38 20.62 20.87 20.62 20.25V3.75C20.62 3.13 20.12 2.62 19.5 2.62H13.5C12.88 2.62 12.38 3.13 12.38 3.75C12.38 4.37 12.88 4.88 13.5 4.88H18.38V19.12H13.5C12.88 19.12 12.38 19.63 12.38 20.25ZM2.2 11.2C1.99 11.42 1.87 11.7 1.87 12C1.87 12.3 1.99 12.59 2.2 12.8L5.95 16.55C6.4 16.99 7.11 16.99 7.55 16.55C7.99 16.11 7.99 15.39 7.55 14.95L5.72 13.12H13.5C14.12 13.12 14.62 12.62 14.62 12C14.62 11.38 14.12 10.88 13.5 10.88H5.72L7.55 9.05C7.99 8.61 7.99 7.89 7.55 7.45C7.11 7.01 6.39 7.01 5.95 7.45Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M12.62 20.25Q12.62 21.12 13.5 21.12H19.5Q20.38 21.12 20.38 20.25V3.75Q20.38 2.88 19.5 2.88H13.5Q12.62 2.88 12.62 3.75Q12.62 4.62 13.5 4.62H18.62V19.38H13.5Q12.62 19.38 12.62 20.25ZM2.38 11.38Q2.12 11.64 2.12 12Q2.12 12.36 2.38 12.62L6.13 16.37Q6.39 16.63 6.75 16.63Q7.11 16.63 7.37 16.37Q7.99 15.75 7.37 15.13L5.11 12.88H13.5Q14.38 12.88 14.38 12Q14.38 11.12 13.5 11.12H5.11L7.37 8.87Q7.63 8.61 7.63 8.25Q7.63 7.89 7.37 7.63Q7.11 7.37 6.75 7.37Q6.39 7.37 6.13 7.63Z", fill: "currentColor" }),
  Markdown: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M21.75 4.12C22.79 4.12 23.62 4.96 23.62 6V18C23.62 19.04 22.79 19.88 21.75 19.88H2.25C1.21 19.88 0.38 19.04 0.38 18V6C0.38 4.96 1.21 4.12 2.25 4.12ZM21.38 17.62V6.38H2.62V17.62ZM4.5 13.88V10.12C4.5 9.67 4.77 9.26 5.19 9.08C5.61 8.91 6.1 9.01 6.42 9.33L8.25 11.16L10.08 9.33C10.4 9 10.89 8.91 11.31 9.08C11.73 9.26 12 9.67 12 10.12V13.88C12 14.5 11.5 15 10.88 15C10.25 15 9.75 14.5 9.75 13.88V12.84L9.05 13.55C8.83 13.76 8.55 13.88 8.25 13.88C7.95 13.88 7.66 13.76 7.45 13.55L6.75 12.84V13.88C6.75 14.5 6.25 15 5.62 15C5 15 4.5 14.5 4.5 13.88ZM13.75 11.67C14.13 11.19 14.84 11.11 15.33 11.5L15.38 11.53V10.12C15.38 9.5 15.88 9 16.5 9C17.12 9 17.62 9.5 17.62 10.12V11.53L17.67 11.49C18.16 11.11 18.87 11.18 19.25 11.67C19.64 12.15 19.56 12.86 19.08 13.25L17.2 14.75C16.79 15.08 16.21 15.08 15.8 14.75L13.92 13.25C13.44 12.86 13.36 12.16 13.75 11.67Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M21.75 4.38Q23.38 4.38 23.38 6V18Q23.38 19.62 21.75 19.62H2.25Q0.62 19.62 0.62 18V6Q0.62 4.38 2.25 4.38ZM21.62 6.12H2.38V17.88H21.62V6.12ZM12.12 9.75V14.25Q12.12 15.12 11.25 15.12Q10.38 15.12 10.38 14.25V11.86L8.87 13.37Q8.61 13.63 8.25 13.63Q7.89 13.63 7.63 13.37L6.12 11.86V14.25Q6.12 15.12 5.25 15.12Q4.38 15.12 4.38 14.25V9.75Q4.37 9.17 4.92 8.94Q5.46 8.72 5.87 9.13L8.25 11.51L10.63 9.13Q11.04 8.72 11.58 8.94Q12.13 9.16 12.12 9.75ZM19.63 12Q19.63 12.36 19.37 12.62L17.12 14.87Q16.86 15.13 16.5 15.13Q16.14 15.13 15.88 14.87L13.63 12.62Q13.01 12 13.63 11.38Q14.25 10.76 14.87 11.38L15.62 12.14V9.75Q15.62 8.88 16.5 8.88Q17.38 8.88 17.38 9.75V12.14L18.13 11.38Q18.39 11.12 18.75 11.12Q19.11 11.12 19.37 11.38L19.37 11.38Q19.63 11.64 19.63 12Z", fill: "currentColor" }),
  Attachment: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M19.92 12.8 12.23 20.48C10.03 22.68 6.47 22.68 4.27 20.48C2.07 18.28 2.07 14.72 4.27 12.53L13.47 3.35C14.94 1.88 17.31 1.89 18.78 3.35C20.24 4.82 20.24 7.19 18.78 8.65L18.76 8.67L9.78 17.31C9.33 17.75 8.62 17.73 8.19 17.28C7.76 16.84 7.77 16.12 8.22 15.69L17.19 7.06C17.78 6.47 17.77 5.52 17.19 4.93C16.6 4.35 15.65 4.35 15.06 4.94L5.86 14.12C4.54 15.43 4.54 17.57 5.86 18.89C7.18 20.21 9.32 20.21 10.64 18.89L18.33 11.2C18.77 10.76 19.48 10.76 19.92 11.2C20.36 11.64 20.36 12.35 19.92 12.8Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M19.74 11.38 19.74 11.38Q20 11.64 20 12Q20 12.36 19.74 12.62L12.05 20.31Q10.48 21.88 8.25 21.88Q6.02 21.88 4.45 20.31Q2.88 18.73 2.88 16.5Q2.88 14.28 4.45 12.7L13.76 3.26Q14.89 2.13 16.5 2.12Q18.1 2.12 19.24 3.26Q21.98 6 19.24 8.74L9.93 18.18Q8.25 19.86 6.57 18.18Q4.89 16.5 6.57 14.82L14.38 6.89Q14.73 6.51 15.23 6.64Q15.72 6.76 15.86 7.26Q15.99 7.76 15.62 8.11L7.81 16.05Q7.63 16.24 7.63 16.5Q7.63 16.76 7.81 16.94Q8.25 17.38 8.69 16.94L18 7.51Q18.62 6.88 18.62 6Q18.62 5.12 18 4.5Q17.35 3.84 16.69 3.76C16.56 3.75 16.44 3.75 16.31 3.76Q15.65 3.84 14.99 4.49L5.69 13.93Q5.05 14.58 4.73 15.22C4.43 16.04 4.43 16.95 4.72 17.77Q5.04 18.42 5.69 19.06Q6.33 19.7 6.97 20.03C7.8 20.32 8.7 20.32 9.53 20.03Q10.17 19.71 10.81 19.06L18.51 11.38Q19.13 10.76 19.74 11.38ZM20.02 4.72C20.32 5.54 20.32 6.45 20.03 7.28Q20.66 6 20.02 4.72ZM8.05 18.75Q8.25 18.77 8.45 18.75C8.32 18.76 8.18 18.76 8.05 18.75ZM6 16.31Q5.98 16.5 6 16.69C5.99 16.56 5.99 16.44 6 16.31Z", fill: "currentColor" }),
  Alphabet: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M8.52 4.77 14.52 17.52C14.78 18.08 14.54 18.75 13.98 19.02C13.42 19.28 12.75 19.04 12.48 18.48L11.02 15.38H3.98L2.52 18.48C2.25 19.03 1.58 19.26 1.03 19C0.48 18.74 0.23 18.08 0.48 17.52L6.48 4.77C6.67 4.38 7.06 4.12 7.5 4.12C7.94 4.12 8.33 4.38 8.52 4.77ZM18.75 7.88C21.02 7.88 22.88 9.56 22.88 11.62V18C22.87 18.5 22.55 18.93 22.07 19.08C21.6 19.22 21.09 19.03 20.81 18.62C20.18 18.95 19.47 19.13 18.75 19.12C16.48 19.12 14.62 17.44 14.62 15.38C14.62 13.31 16.48 11.62 18.75 11.62C19.4 11.62 20.04 11.76 20.62 12.03V11.62C20.62 10.79 19.78 10.12 18.75 10.12C18.07 10.12 17.57 10.26 17.29 10.55C17.01 10.85 16.59 10.98 16.18 10.88C15.78 10.78 15.47 10.46 15.37 10.06C15.27 9.65 15.4 9.23 15.71 8.95C16.43 8.24 17.45 7.88 18.75 7.88ZM5.04 13.12H9.96L7.5 7.89ZM18.75 16.88C19.78 16.88 20.62 16.2 20.62 15.38C20.62 14.55 19.78 13.88 18.75 13.88C17.72 13.88 16.88 14.55 16.88 15.38C16.88 16.2 17.72 16.88 18.75 16.88Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M8.29 4.88 14.29 17.63Q14.45 17.96 14.32 18.3Q14.2 18.64 13.87 18.79Q13.08 19.16 12.71 18.37L11.18 15.12H3.82L2.29 18.37Q2.14 18.7 1.8 18.82Q1.46 18.95 1.13 18.79Q0.8 18.64 0.68 18.3Q0.55 17.96 0.71 17.63L6.71 4.88Q6.94 4.37 7.5 4.37Q8.06 4.37 8.29 4.88ZM18.75 8.88Q22.62 8.88 22.62 12.38V18Q22.66 18.87 21.79 18.91Q21.03 18.95 20.9 18.28Q19.92 18.88 18.75 18.87Q16.62 18.88 15.66 17.81Q14.88 16.95 14.88 15.38Q14.88 11.88 18.75 11.88Q19.9 11.87 20.88 12.45V12.38Q20.88 10.62 18.75 10.62Q17.62 10.62 17.12 11.12Q17.11 11.12 17.11 11.12Q16.49 11.71 15.89 11.1Q15.29 10.5 15.88 9.88Q15.88 9.88 15.88 9.88Q16.9 8.88 18.75 8.88ZM7.5 7.31 4.64 13.38H10.36L7.5 7.31ZM18.75 17.12Q20.88 17.12 20.88 15.38Q20.88 13.62 18.75 13.62Q16.62 13.62 16.62 15.38Q16.62 17.12 18.75 17.12ZM22.14 10.94Q21.7 9.77 20.43 9.36C21.18 9.7 21.78 10.25 22.14 10.94ZM17.07 12.36Q15.8 12.77 15.36 13.94C15.72 13.25 16.32 12.7 17.07 12.36ZM15.36 16.81Q15.8 17.98 17.07 18.39C16.32 18.05 15.72 17.5 15.36 16.81Z", fill: "currentColor" }),
  AlphabetUnderline: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M5.52 16.77C4.96 16.5 4.72 15.83 4.98 15.27L10.98 2.52C11.17 2.13 11.56 1.87 12 1.87C12.44 1.87 12.83 2.13 13.02 2.52L19.02 15.27C19.28 15.83 19.04 16.5 18.48 16.77C17.92 17.03 17.25 16.79 16.98 16.23L15.52 13.12H8.48L7.02 16.23C6.89 16.5 6.66 16.71 6.38 16.81C6.1 16.91 5.79 16.9 5.52 16.77ZM21.38 20.25C21.38 20.87 20.87 21.38 20.25 21.38H3.75C3.13 21.38 2.62 20.87 2.62 20.25C2.62 19.63 3.13 19.12 3.75 19.12H20.25C20.87 19.12 21.38 19.63 21.38 20.25ZM12 5.64 9.54 10.88H14.46Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M5.63 16.54Q5.3 16.39 5.18 16.05Q5.05 15.71 5.21 15.38L11.21 2.63Q11.44 2.12 12 2.12Q12.56 2.12 12.79 2.63L18.79 15.38Q18.95 15.71 18.82 16.05Q18.7 16.39 18.37 16.54Q18.04 16.7 17.7 16.57Q17.36 16.45 17.21 16.12L15.68 12.88H8.32L6.79 16.12Q6.64 16.45 6.3 16.57Q5.96 16.7 5.63 16.54ZM21.12 20.25Q21.12 21.12 20.25 21.12H3.75Q2.88 21.12 2.88 20.25Q2.88 19.38 3.75 19.38H20.25Q21.12 19.38 21.12 20.25ZM9.14 11.12H14.86L12 5.06L9.14 11.12Z", fill: "currentColor" }),
  Text: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M19.88 5.25V8.25C19.88 8.87 19.37 9.38 18.75 9.38C18.13 9.38 17.62 8.87 17.62 8.25V6.38H13.12V17.62H15C15.62 17.62 16.12 18.13 16.12 18.75C16.12 19.37 15.62 19.88 15 19.88H9C8.38 19.88 7.88 19.37 7.88 18.75C7.88 18.13 8.38 17.62 9 17.62H10.88V6.38H6.38V8.25C6.38 8.87 5.87 9.38 5.25 9.38C4.63 9.38 4.12 8.87 4.12 8.25V5.25C4.12 4.63 4.63 4.12 5.25 4.12H18.75C19.37 4.12 19.88 4.63 19.88 5.25Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M19.62 5.25V8.25Q19.62 9.12 18.75 9.12Q17.88 9.12 17.88 8.25V6.12H12.88V17.88H15Q15.88 17.88 15.88 18.75Q15.88 19.62 15 19.62H9Q8.12 19.62 8.12 18.75Q8.12 17.88 9 17.88H11.12V6.12H6.12V8.25Q6.12 9.12 5.25 9.12Q4.38 9.12 4.38 8.25V5.25Q4.38 4.38 5.25 4.38H18.75Q19.62 4.38 19.62 5.25Z", fill: "currentColor" }),
  Heading1: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M13.5 4.12C14.12 4.12 14.62 4.63 14.62 5.25V16.5C14.62 17.12 14.12 17.62 13.5 17.62C12.88 17.62 12.38 17.12 12.38 16.5V12H4.88V16.5C4.88 17.12 4.37 17.62 3.75 17.62C3.13 17.62 2.62 17.12 2.62 16.5V5.25C2.62 4.63 3.13 4.12 3.75 4.12C4.37 4.12 4.88 4.63 4.88 5.25V9.75H12.38V5.25C12.38 4.63 12.88 4.12 13.5 4.12ZM22.12 10.5V19.5C22.12 20.12 21.62 20.62 21 20.62C20.38 20.62 19.88 20.12 19.88 19.5V12.6L19.37 12.94C18.86 13.28 18.16 13.14 17.81 12.62C17.47 12.11 17.61 11.41 18.13 11.06L20.38 9.56C20.72 9.33 21.17 9.31 21.53 9.51C21.9 9.7 22.13 10.08 22.12 10.5Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M14.38 5.25V16.5Q14.38 17.38 13.5 17.38Q12.62 17.38 12.62 16.5V11.75H4.62V16.5Q4.62 17.38 3.75 17.38Q2.88 17.38 2.88 16.5V5.25Q2.88 4.38 3.75 4.38Q4.62 4.38 4.62 5.25V10H12.62V5.25Q12.62 4.38 13.5 4.38Q14.38 4.38 14.38 5.25ZM21.41 9.73 21.41 9.73Q21.87 9.98 21.87 10.5L21.88 19.5Q21.88 20.38 21 20.38Q20.12 20.38 20.12 19.5V12.14L19.24 12.73Q18.93 12.93 18.58 12.86Q18.22 12.79 18.02 12.49Q17.82 12.19 17.89 11.83Q17.96 11.48 18.26 11.28L20.51 9.78Q20.95 9.49 21.41 9.73Z", fill: "currentColor" }),
  Heading2: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M14.62 5.25V16.5C14.62 17.12 14.12 17.62 13.5 17.62C12.88 17.62 12.38 17.12 12.38 16.5V12H4.88V16.5C4.88 17.12 4.37 17.62 3.75 17.62C3.13 17.62 2.62 17.12 2.62 16.5V5.25C2.62 4.63 3.13 4.12 3.75 4.12C4.37 4.12 4.88 4.63 4.88 5.25V9.75H12.38V5.25C12.38 4.63 12.88 4.12 13.5 4.12C14.12 4.12 14.62 4.63 14.62 5.25ZM22.5 18.38C23.12 18.38 23.62 18.88 23.62 19.5C23.62 20.12 23.12 20.62 22.5 20.62H18C17.57 20.62 17.18 20.38 16.99 20C16.8 19.62 16.84 19.17 17.1 18.83L21.15 13.43C21.4 13.11 21.46 12.68 21.3 12.3C21.14 11.93 20.8 11.67 20.39 11.62C19.99 11.57 19.59 11.74 19.35 12.07C19.28 12.16 19.23 12.27 19.19 12.38C18.98 12.96 18.34 13.27 17.75 13.06C17.17 12.85 16.86 12.21 17.07 11.62C17.51 10.37 18.65 9.5 19.97 9.39C21.3 9.28 22.56 9.96 23.21 11.12C23.85 12.29 23.74 13.72 22.94 14.78L20.25 18.38Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M14.38 5.25V16.5Q14.38 17.38 13.5 17.38Q12.62 17.38 12.62 16.5V11.75H4.62V16.5Q4.62 17.38 3.75 17.38Q2.88 17.38 2.88 16.5V5.25Q2.88 4.38 3.75 4.38Q4.62 4.38 4.62 5.25V10H12.62V5.25Q12.62 4.38 13.5 4.38Q14.38 4.38 14.38 5.25ZM22.5 18.62Q23.38 18.62 23.38 19.5Q23.38 20.38 22.5 20.38H18Q17.46 20.38 17.22 19.89Q16.98 19.41 17.3 18.98L21.35 13.58Q21.35 13.58 21.35 13.58Q21.85 12.94 21.54 12.2Q21.23 11.46 20.43 11.36Q19.63 11.27 19.15 11.92Q19.02 12.09 18.95 12.29Q18.79 12.78 18.29 12.87Q17.78 12.97 17.45 12.58Q17.12 12.19 17.3 11.71Q17.98 9.8 19.99 9.64Q22.01 9.47 22.99 11.24Q23.96 13.01 22.75 14.63L19.75 18.62Z", fill: "currentColor" }),
  Heading3: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M13.5 4.12C14.12 4.12 14.62 4.63 14.62 5.25V16.5C14.62 17.12 14.12 17.62 13.5 17.62C12.88 17.62 12.38 17.12 12.38 16.5V12H4.88V16.5C4.88 17.12 4.37 17.62 3.75 17.62C3.13 17.62 2.62 17.12 2.62 16.5V5.25C2.62 4.63 3.13 4.12 3.75 4.12C4.37 4.12 4.88 4.63 4.88 5.25V9.75H12.38V5.25C12.38 4.63 12.88 4.12 13.5 4.12ZM23.62 16.88C23.63 18.4 22.7 19.77 21.29 20.35C19.88 20.92 18.26 20.59 17.2 19.5C16.9 19.22 16.79 18.79 16.9 18.4C17 18.01 17.31 17.7 17.71 17.6C18.11 17.5 18.52 17.63 18.8 17.93C19.28 18.41 20.02 18.52 20.62 18.18C21.21 17.84 21.5 17.15 21.32 16.49C21.15 15.83 20.56 15.38 19.88 15.38C19.46 15.37 19.07 15.14 18.88 14.77C18.68 14.4 18.71 13.95 18.95 13.6L20.34 11.62H18C17.38 11.62 16.88 11.12 16.88 10.5C16.88 9.88 17.38 9.38 18 9.38H22.5C22.92 9.38 23.3 9.61 23.5 9.98C23.69 10.35 23.66 10.8 23.42 11.15L21.7 13.6C22.89 14.26 23.62 15.52 23.62 16.88Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M14.38 5.25V16.5Q14.38 17.38 13.5 17.38Q12.62 17.38 12.62 16.5V11.75H4.62V16.5Q4.62 17.38 3.75 17.38Q2.88 17.38 2.88 16.5V5.25Q2.88 4.38 3.75 4.38Q4.62 4.38 4.62 5.25V10H12.62V5.25Q12.62 4.38 13.5 4.38Q14.38 4.38 14.38 5.25ZM20.82 11.38H18Q17.12 11.38 17.12 10.5Q17.12 9.62 18 9.62H22.5Q23.03 9.63 23.28 10.1Q23.52 10.57 23.21 11.01L21.33 13.69Q23.37 14.6 23.38 16.87Q23.37 19.23 21.2 20.11Q19.02 21 17.38 19.33Q17 18.97 17.13 18.47Q17.27 17.96 17.77 17.84Q18.28 17.72 18.63 18.1Q19.57 19.06 20.74 18.4Q21.91 17.73 21.57 16.43Q21.22 15.13 19.87 15.13Q19.34 15.12 19.1 14.65Q18.85 14.18 19.16 13.75L20.82 11.38Z", fill: "currentColor" }),
  Bold: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M17.35 10.73C19.3 11.8 20.27 14.06 19.72 16.21C19.17 18.37 17.22 19.87 15 19.88H7.5C6.88 19.88 6.38 19.37 6.38 18.75V4.5C6.38 3.88 6.88 3.38 7.5 3.38H13.88C15.61 3.38 17.2 4.38 17.94 5.95C18.69 7.53 18.46 9.39 17.35 10.73ZM15 17.62C16.45 17.62 17.62 16.45 17.62 15C17.62 13.55 16.45 12.38 15 12.38H8.62V17.62ZM8.62 5.62V10.12H13.88C15.12 10.12 16.12 9.12 16.12 7.88C16.12 6.63 15.12 5.62 13.88 5.62Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M16.95 10.81Q20.26 12.28 19.53 15.91Q18.79 19.62 15 19.62H7.5Q6.62 19.62 6.62 18.75V4.5Q6.62 3.62 7.5 3.62H13.88Q16.74 3.63 17.81 6.29Q18.85 8.86 16.95 10.81ZM15 17.88Q15.87 17.88 16.48 17.61C16.95 17.34 17.34 16.95 17.61 16.48Q17.88 15.87 17.88 15Q17.88 14.13 17.61 13.52C17.34 13.05 16.95 12.66 16.48 12.39Q15.87 12.12 15 12.12H8.38V17.88ZM8.38 5.38V10.38H13.88Q14.74 10.38 15.31 10.07C15.61 9.87 15.87 9.61 16.07 9.31Q16.38 8.74 16.38 7.88Q16.38 7.01 16.07 6.44C15.87 6.14 15.61 5.88 15.31 5.68Q14.74 5.37 13.88 5.37L8.38 5.38ZM18.57 12.26C18.87 12.65 19.11 13.1 19.27 13.57Q19.06 12.84 18.57 12.26ZM18.39 17.96C18.06 18.34 17.67 18.66 17.24 18.91Q17.92 18.56 18.39 17.96Z", fill: "currentColor" }),
  Italic: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M19.12 5.25C19.12 5.87 18.62 6.38 18 6.38H15.06L11.31 17.62H13.5C14.12 17.62 14.62 18.13 14.62 18.75C14.62 19.37 14.12 19.88 13.5 19.88H6C5.38 19.88 4.88 19.37 4.88 18.75C4.88 18.13 5.38 17.62 6 17.62H8.94L12.69 6.38H10.5C9.88 6.38 9.38 5.87 9.38 5.25C9.38 4.63 9.88 4.12 10.5 4.12H18C18.62 4.12 19.12 4.63 19.12 5.25Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M18.88 5.25Q18.88 6.12 18 6.12H14.88L10.96 17.88H13.5Q14.38 17.88 14.38 18.75Q14.38 19.62 13.5 19.62H6Q5.12 19.62 5.12 18.75Q5.12 17.88 6 17.88H9.12L13.04 6.12H10.5Q9.62 6.12 9.62 5.25Q9.62 4.38 10.5 4.38H18Q18.88 4.38 18.88 5.25Z", fill: "currentColor" }),
  Underline: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M12 18.38C8.48 18.37 5.63 15.52 5.62 12V5.25C5.62 4.63 6.13 4.12 6.75 4.12C7.37 4.12 7.88 4.63 7.88 5.25V12C7.88 14.28 9.72 16.12 12 16.12C14.28 16.12 16.12 14.28 16.12 12V5.25C16.12 4.63 16.63 4.12 17.25 4.12C17.87 4.12 18.38 4.63 18.38 5.25V12C18.37 15.52 15.52 18.37 12 18.38ZM19.12 21C19.12 21.62 18.62 22.12 18 22.12H6C5.38 22.12 4.88 21.62 4.88 21C4.88 20.38 5.38 19.88 6 19.88H18C18.62 19.88 19.12 20.38 19.12 21Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M12 18.88Q9.46 18.87 7.67 17.08Q5.88 15.29 5.87 12.75L5.88 5.25Q5.88 4.38 6.75 4.38Q7.62 4.38 7.62 5.25V12.75Q7.62 14.56 8.91 15.84Q10.19 17.12 12 17.12Q13.81 17.12 15.09 15.84Q16.38 14.56 16.38 12.75V5.25Q16.38 4.38 17.25 4.38Q18.12 4.38 18.12 5.25V12.75Q18.12 15.29 16.33 17.08Q14.54 18.87 12 18.88ZM18.88 21Q18.88 21.88 18 21.88H6Q5.12 21.88 5.12 21Q5.12 20.12 6 20.12H18Q18.88 20.12 18.88 21Z", fill: "currentColor" }),
  Strike: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M21.38 12C21.38 12.62 20.87 13.12 20.25 13.12H17.42C18.06 13.85 18.39 14.79 18.38 15.75C18.38 17.1 17.64 18.41 16.37 19.32C15.19 20.16 13.64 20.62 12 20.62C10.36 20.62 8.81 20.16 7.63 19.32C6.36 18.41 5.62 17.1 5.62 15.75C5.62 15.13 6.13 14.62 6.75 14.62C7.37 14.62 7.88 15.13 7.88 15.75C7.88 17.17 9.76 18.38 12 18.38C14.24 18.38 16.12 17.17 16.12 15.75C16.12 14.55 15.25 13.86 12.81 13.12H3.75C3.13 13.12 2.62 12.62 2.62 12C2.62 11.38 3.13 10.88 3.75 10.88H20.25C20.87 10.88 21.38 11.38 21.38 12ZM7.04 9.38C6.42 9.38 5.92 8.87 5.92 8.25C5.92 5.47 8.53 3.38 12 3.38C14.46 3.38 16.51 4.43 17.48 6.21C17.75 6.75 17.54 7.4 17.01 7.69C16.49 7.98 15.83 7.8 15.51 7.29C14.94 6.25 13.63 5.62 12 5.62C9.81 5.62 8.17 6.75 8.17 8.25C8.17 8.87 7.66 9.38 7.04 9.38Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M21.12 12Q21.12 12.88 20.25 12.88H16.84Q18.12 14.03 18.12 15.75Q18.12 17.76 16.22 19.11Q14.46 20.38 12 20.38Q9.54 20.38 7.78 19.11Q5.88 17.76 5.88 15.75Q5.88 14.88 6.75 14.88Q7.62 14.88 7.62 15.75Q7.62 16.37 7.83 16.85C8.24 17.53 9.03 18.09 10 18.43Q10.85 18.62 12 18.62Q13.15 18.62 14 18.43C14.97 18.09 15.76 17.53 16.17 16.85Q16.38 16.37 16.38 15.75Q16.38 13.93 12.85 12.88H3.75Q2.88 12.88 2.88 12Q2.88 11.12 3.75 11.12H20.25Q21.12 11.12 21.12 12ZM7.16 9.88Q6.52 9.87 6.32 9.27Q6.16 8.77 6.17 8.25Q6.17 6.27 7.85 4.94Q9.52 3.62 12 3.62Q15.78 3.62 17.27 6.33Q17.27 6.33 17.27 6.33Q17.63 7.08 16.9 7.48Q16.18 7.88 15.74 7.18Q15.74 7.17 15.73 7.17Q14.75 5.38 12 5.38Q10.24 5.38 9.07 6.21Q7.92 7.03 7.92 8.25Q7.91 8.5 7.99 8.73Q8.13 9.15 7.86 9.51Q7.6 9.88 7.16 9.88Z", fill: "currentColor" }),
  Link: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M20.48 3.52 20.48 3.52C22.68 5.72 22.68 9.28 20.48 11.48L17.66 14.3C17.22 14.74 16.51 14.74 16.07 14.3C15.63 13.86 15.63 13.15 16.07 12.7L18.89 9.89C20.21 8.57 20.21 6.43 18.89 5.11C17.57 3.8 15.44 3.8 14.12 5.11L11.3 7.93C10.86 8.37 10.14 8.37 9.7 7.93C9.26 7.49 9.26 6.78 9.7 6.34L12.53 3.52C14.73 1.32 18.29 1.32 20.48 3.52ZM12.7 16.07 12.7 16.07C13.14 15.63 13.86 15.63 14.3 16.07C14.74 16.51 14.74 17.22 14.3 17.66L11.48 20.48C9.28 22.68 5.72 22.68 3.52 20.48C1.32 18.28 1.32 14.72 3.52 12.52L6.34 9.7C6.78 9.26 7.49 9.26 7.93 9.7C8.37 10.14 8.37 10.85 7.93 11.3L5.11 14.11C3.79 15.43 3.79 17.57 5.11 18.89C6.43 20.21 8.57 20.21 9.89 18.89ZM8.2 14.2 14.2 8.2C14.64 7.76 15.36 7.76 15.8 8.2C16.24 8.65 16.24 9.36 15.8 9.8L9.8 15.8C9.36 16.24 8.64 16.24 8.2 15.8C7.76 15.36 7.76 14.65 8.2 14.2Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M12.88 16.24Q13.5 15.63 14.12 16.24Q14.74 16.86 14.12 17.48L11.3 20.3Q9.73 21.88 7.5 21.88Q5.27 21.88 3.7 20.3Q2.12 18.73 2.12 16.5Q2.12 14.27 3.7 12.7L6.52 9.88Q7.14 9.26 7.75 9.88Q8.37 10.5 7.75 11.12L4.94 13.94Q3.43 15.41 3.97 17.45Q4.5 19.5 6.54 20.03Q8.59 20.57 10.06 19.06ZM20.3 3.7Q21.88 5.27 21.88 7.5Q21.88 9.73 20.3 11.3L17.48 14.12Q16.86 14.74 16.24 14.12Q15.63 13.5 16.24 12.89L19.06 10.07Q19.71 9.41 20.02 8.75C20.29 7.95 20.29 7.08 20 6.28Q19.69 5.62 19.03 4.97Q18.38 4.32 17.73 4C16.93 3.72 16.05 3.71 15.25 3.99Q14.6 4.3 13.94 4.94L11.12 7.75Q10.5 8.37 9.88 7.75Q9.26 7.14 9.88 6.52L12.7 3.7Q14.27 2.12 16.5 2.12Q18.73 2.12 20.3 3.7ZM15.62 8.38Q15.88 8.64 15.88 9Q15.88 9.36 15.62 9.62L9.62 15.62Q9 16.24 8.38 15.62Q7.76 15 8.38 14.38L14.38 8.38Q14.64 8.12 15 8.12Q15.36 8.12 15.62 8.38Z", fill: "currentColor" }),
  Code: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M15.38 2.69C15.97 2.9 16.27 3.55 16.06 4.13L10.06 20.63C9.9 21.08 9.47 21.38 9 21.38C8.87 21.38 8.74 21.35 8.62 21.31C8.03 21.09 7.73 20.45 7.94 19.87L13.94 3.37C14.15 2.78 14.8 2.48 15.38 2.69ZM23.22 11.14C23.48 11.35 23.62 11.67 23.62 12C23.62 12.33 23.48 12.65 23.22 12.86L18.72 16.61C18.41 16.88 17.99 16.95 17.61 16.81C17.23 16.67 16.95 16.34 16.88 15.94C16.82 15.55 16.97 15.14 17.28 14.89L20.74 12L17.28 9.11C16.97 8.86 16.82 8.45 16.88 8.06C16.95 7.66 17.23 7.33 17.61 7.19C17.99 7.05 18.41 7.12 18.72 7.39ZM6.72 9.11 3.26 12 6.72 14.89C7.03 15.14 7.18 15.55 7.12 15.94C7.05 16.34 6.77 16.67 6.39 16.81C6.01 16.95 5.59 16.88 5.28 16.61L0.78 12.86C0.52 12.65 0.38 12.33 0.38 12C0.38 11.67 0.52 11.35 0.78 11.14L5.28 7.39C5.76 6.99 6.46 7.06 6.86 7.54C7.25 8.01 7.19 8.72 6.72 9.11Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M15.3 2.93Q15.64 3.05 15.79 3.38Q15.95 3.71 15.82 4.05L9.82 20.55Q9.61 21.13 9 21.12Q8.85 21.13 8.7 21.07Q8.36 20.95 8.21 20.62Q8.05 20.29 8.18 19.95L14.18 3.45Q14.3 3.11 14.63 2.96Q14.96 2.8 15.3 2.93ZM6.56 8.92 2.87 12 6.56 15.08Q6.96 15.4 6.87 15.9Q6.79 16.41 6.31 16.58Q5.83 16.76 5.44 16.42L0.94 12.67Q0.63 12.41 0.63 12Q0.63 11.59 0.94 11.33L5.44 7.58Q5.72 7.35 6.08 7.38Q6.44 7.41 6.67 7.69Q7.23 8.36 6.56 8.92ZM23.06 11.33Q23.37 11.59 23.37 12Q23.37 12.41 23.06 12.67L18.56 16.42Q18.17 16.76 17.69 16.58Q17.21 16.41 17.13 15.9Q17.04 15.4 17.44 15.08L21.13 12L17.44 8.92Q17.16 8.69 17.13 8.33Q17.1 7.97 17.33 7.69Q17.56 7.41 17.92 7.38Q18.28 7.35 18.56 7.58Z", fill: "currentColor" }),
  BlockCode: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M5.14 11.2C5 11.49 4.82 11.76 4.6 12C4.82 12.24 5 12.51 5.14 12.8C5.62 13.8 5.62 14.98 5.62 16.12C5.62 18.56 5.8 19.12 7.5 19.12C8.12 19.12 8.62 19.63 8.62 20.25C8.62 20.87 8.12 21.38 7.5 21.38C5.71 21.38 4.48 20.73 3.86 19.45C3.38 18.45 3.38 17.27 3.38 16.12C3.38 13.69 3.2 13.12 1.5 13.12C0.88 13.12 0.38 12.62 0.38 12C0.38 11.38 0.88 10.88 1.5 10.88C3.2 10.88 3.38 10.31 3.38 7.88C3.38 6.73 3.38 5.55 3.86 4.55C4.48 3.27 5.71 2.62 7.5 2.62C8.12 2.62 8.62 3.13 8.62 3.75C8.62 4.37 8.12 4.88 7.5 4.88C5.8 4.88 5.62 5.44 5.62 7.88C5.62 9.02 5.62 10.2 5.14 11.2ZM22.5 10.88C23.12 10.88 23.62 11.38 23.62 12C23.62 12.62 23.12 13.12 22.5 13.12C20.8 13.12 20.62 13.69 20.62 16.12C20.62 17.27 20.62 18.45 20.14 19.45C19.52 20.73 18.29 21.38 16.5 21.38C15.88 21.38 15.38 20.87 15.38 20.25C15.38 19.63 15.88 19.12 16.5 19.12C18.2 19.12 18.38 18.56 18.38 16.12C18.38 14.98 18.38 13.8 18.87 12.8C19.01 12.51 19.19 12.24 19.41 12C19.19 11.76 19 11.49 18.86 11.2C18.38 10.2 18.38 9.02 18.38 7.88C18.38 5.44 18.2 4.88 16.5 4.88C15.88 4.88 15.38 4.37 15.38 3.75C15.38 3.13 15.88 2.62 16.5 2.62C18.29 2.62 19.52 3.27 20.14 4.55C20.62 5.55 20.62 6.73 20.62 7.88C20.62 10.31 20.8 10.88 22.5 10.88Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M22.5 11.12Q23.38 11.12 23.38 12Q23.38 12.88 22.5 12.88Q20.38 12.88 20.38 16.12Q20.38 18.39 19.91 19.34Q19.05 21.12 16.5 21.12Q15.62 21.12 15.62 20.25Q15.62 19.38 16.5 19.38Q18.62 19.38 18.62 16.12Q18.62 13.86 19.09 12.91Q19.33 12.39 19.76 12Q19.33 11.61 19.09 11.09Q18.62 10.14 18.62 7.88Q18.62 4.62 16.5 4.62Q15.62 4.62 15.62 3.75Q15.62 2.88 16.5 2.88Q19.05 2.88 19.91 4.66Q20.38 5.61 20.38 7.88Q20.38 11.12 22.5 11.12ZM4.24 12Q4.66 12.39 4.91 12.91Q5.37 13.86 5.37 16.12Q5.37 19.38 7.5 19.38Q8.37 19.38 8.37 20.25Q8.37 21.12 7.5 21.12Q4.95 21.12 4.09 19.34Q3.62 18.39 3.62 16.12Q3.62 12.88 1.5 12.88Q1.14 12.88 0.88 12.62Q0.62 12.36 0.62 12Q0.62 11.56 0.84 11.34Q1.06 11.12 1.5 11.12Q3.62 11.12 3.62 7.88Q3.62 5.61 4.09 4.66Q4.95 2.88 7.5 2.88Q8.38 2.88 8.38 3.75Q8.38 4.62 7.5 4.62Q5.38 4.62 5.38 7.88Q5.38 10.14 4.91 11.09Q4.66 11.62 4.24 12ZM3.66 14.36C3.55 13.64 3.29 13.16 2.69 12.93Q3.38 13.35 3.66 14.36ZM5.33 17.89C5.44 18.61 5.7 19.09 6.31 19.32Q5.62 18.9 5.33 17.89ZM18.67 17.89Q18.38 18.9 17.69 19.32C18.29 19.09 18.55 18.61 18.67 17.89ZM2.69 11.07C3.29 10.84 3.55 10.36 3.66 9.64Q3.38 10.65 2.69 11.07ZM17.69 4.68Q18.38 5.1 18.67 6.11C18.55 5.39 18.29 4.91 17.69 4.68ZM20.33 14.36Q20.62 13.35 21.31 12.93C20.71 13.16 20.45 13.64 20.33 14.36ZM21.31 11.07Q20.62 10.65 20.33 9.64C20.45 10.36 20.71 10.84 21.31 11.07ZM5.33 6.11Q5.62 5.1 6.31 4.68C5.71 4.91 5.45 5.39 5.33 6.11Z", fill: "currentColor" }),
  BlockQuote: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M10.88 6.75V15C10.87 17.48 8.86 19.5 6.38 19.5C5.96 19.5 5.62 19.16 5.62 18.75C5.62 18.34 5.96 18 6.38 18C8.03 18 9.38 16.66 9.38 15V14.25H3.75C2.92 14.25 2.25 13.58 2.25 12.75V6.75C2.25 5.92 2.92 5.25 3.75 5.25H9.38C10.2 5.25 10.88 5.92 10.88 6.75ZM20.25 5.25C21.08 5.25 21.75 5.92 21.75 6.75V15C21.75 17.48 19.73 19.5 17.25 19.5C16.84 19.5 16.5 19.16 16.5 18.75C16.5 18.34 16.84 18 17.25 18C18.91 18 20.25 16.66 20.25 15V14.25H14.62C13.8 14.25 13.12 13.58 13.12 12.75V6.75C13.12 5.92 13.8 5.25 14.62 5.25Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M20.25 5.12Q21.88 5.12 21.88 6.75V15Q21.87 16.91 20.52 18.27Q19.16 19.62 17.25 19.62Q16.38 19.62 16.38 18.75Q16.38 17.88 17.25 17.88Q18.12 17.88 18.73 17.61C19.2 17.34 19.59 16.95 19.86 16.48Q20.12 15.87 20.12 15V14.38H14.62Q13 14.38 13 12.75V6.75Q13 5.12 14.62 5.12ZM9.38 5.12Q11 5.12 11 6.75V15Q11 16.91 9.64 18.27Q8.29 19.62 6.38 19.62Q5.5 19.62 5.5 18.75Q5.5 17.88 6.38 17.88Q7.25 17.88 7.85 17.61C8.33 17.34 8.72 16.95 8.99 16.48Q9.25 15.87 9.25 15V14.38H3.75Q3.08 14.38 2.6 13.9Q2.12 13.42 2.13 12.75L2.12 6.75Q2.12 5.12 3.75 5.12ZM9.25 12.62V6.88H3.88V12.62H9.25ZM20.12 12.62V6.88H14.75V12.62H20.12Z", fill: "currentColor" }),
  OrderList: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M7.85 14.64C7.95 15.33 7.76 16.03 7.34 16.58L6 18.38H6.75C7.37 18.38 7.88 18.88 7.88 19.5C7.88 20.12 7.37 20.62 6.75 20.62H3.75C3.32 20.62 2.94 20.38 2.74 20C2.55 19.62 2.59 19.17 2.85 18.83L5.54 15.23L5.55 15.22C5.61 15.14 5.63 15.05 5.62 14.96C5.61 14.86 5.55 14.77 5.47 14.71C5.28 14.57 5.01 14.61 4.86 14.79C4.84 14.82 4.82 14.85 4.81 14.88C4.59 15.46 3.95 15.75 3.37 15.54C2.79 15.33 2.49 14.69 2.69 14.11C2.79 13.86 2.92 13.62 3.08 13.41C3.99 12.27 5.62 12.04 6.8 12.89C7.37 13.31 7.75 13.94 7.85 14.64ZM21.38 12C21.38 12.62 20.87 13.12 20.25 13.12H10.88C10.25 13.12 9.75 12.62 9.75 12C9.75 11.38 10.25 10.88 10.88 10.88H20.25C20.87 10.88 21.38 11.38 21.38 12ZM20.25 16.88C20.87 16.88 21.38 17.38 21.38 18C21.38 18.62 20.87 19.12 20.25 19.12H10.88C10.25 19.12 9.75 18.62 9.75 18C9.75 17.38 10.25 16.88 10.88 16.88ZM10.88 7.12C10.25 7.12 9.75 6.62 9.75 6C9.75 5.38 10.25 4.88 10.88 4.88H20.25C20.87 4.88 21.38 5.38 21.38 6C21.38 6.62 20.87 7.12 20.25 7.12ZM4.12 9.75V5.56C3.57 5.74 2.97 5.46 2.74 4.93C2.51 4.39 2.73 3.77 3.25 3.49L4.75 2.74C5.1 2.57 5.51 2.59 5.84 2.79C6.17 3 6.37 3.36 6.38 3.75V9.75C6.38 10.37 5.87 10.88 5.25 10.88C4.63 10.88 4.12 10.37 4.12 9.75Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M7.6 14.67 7.6 14.68Q7.74 15.65 7.14 16.43L5.5 18.62H6.75Q7.62 18.62 7.62 19.5Q7.62 20.38 6.75 20.38H3.75Q3.21 20.38 2.97 19.89Q2.73 19.41 3.05 18.98L5.74 15.39Q5.74 15.38 5.75 15.37Q5.9 15.17 5.87 14.92Q5.83 14.66 5.62 14.51Q5.08 14.12 4.66 14.63Q4.6 14.71 4.57 14.8Q4.42 15.3 3.9 15.4Q3.38 15.51 3.05 15.09Q2.72 14.68 2.93 14.2Q3.06 13.85 3.28 13.56Q4.74 11.71 6.65 13.1Q7.46 13.68 7.6 14.67ZM20.25 17.12Q21.12 17.12 21.12 18Q21.12 18.88 20.25 18.88H9.75Q8.88 18.88 8.88 18Q8.88 17.12 9.75 17.12ZM21.12 12Q21.12 12.88 20.25 12.88H9.75Q8.88 12.88 8.88 12Q8.88 11.12 9.75 11.12H20.25Q21.12 11.12 21.12 12ZM9.75 6.88Q8.88 6.88 8.88 6Q8.88 5.12 9.75 5.12H20.25Q21.12 5.12 21.12 6Q21.12 6.88 20.25 6.88ZM4.14 5.28Q3.36 5.67 2.97 4.89Q2.58 4.11 3.36 3.72L4.86 2.97Q5.29 2.75 5.71 3.01Q6.13 3.26 6.12 3.75V9.75Q6.12 10.62 5.25 10.62Q4.38 10.62 4.38 9.75V5.17L4.14 5.28Z", fill: "currentColor" }),
  UnorderList: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M20.25 10.88C20.87 10.88 21.38 11.38 21.38 12C21.38 12.62 20.87 13.12 20.25 13.12H8.25C7.63 13.12 7.12 12.62 7.12 12C7.12 11.38 7.63 10.88 8.25 10.88ZM20.25 16.88C20.87 16.88 21.38 17.38 21.38 18C21.38 18.62 20.87 19.12 20.25 19.12H8.25C7.63 19.12 7.12 18.62 7.12 18C7.12 17.38 7.63 16.88 8.25 16.88ZM7.12 6C7.12 5.38 7.63 4.88 8.25 4.88H20.25C20.87 4.88 21.38 5.38 21.38 6C21.38 6.62 20.87 7.12 20.25 7.12H8.25C7.63 7.12 7.12 6.62 7.12 6ZM4.12 4.5C4.95 4.5 5.62 5.17 5.62 6C5.62 6.83 4.95 7.5 4.12 7.5C3.3 7.5 2.62 6.83 2.62 6C2.62 5.17 3.3 4.5 4.12 4.5ZM4.12 10.5C4.95 10.5 5.62 11.17 5.62 12C5.62 12.83 4.95 13.5 4.12 13.5C3.3 13.5 2.62 12.83 2.62 12C2.62 11.17 3.3 10.5 4.12 10.5ZM4.12 16.5C4.95 16.5 5.62 17.17 5.62 18C5.62 18.83 4.95 19.5 4.12 19.5C3.3 19.5 2.62 18.83 2.62 18C2.62 17.17 3.3 16.5 4.12 16.5Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M20.25 17.12Q21.12 17.12 21.12 18Q21.12 18.88 20.25 18.88H8.25Q7.38 18.88 7.38 18Q7.38 17.12 8.25 17.12ZM20.25 11.12Q21.12 11.12 21.12 12Q21.12 12.88 20.25 12.88H8.25Q7.38 12.88 7.38 12Q7.38 11.12 8.25 11.12ZM7.38 6Q7.38 5.12 8.25 5.12H20.25Q21.12 5.12 21.12 6Q21.12 6.88 20.25 6.88H8.25Q7.38 6.88 7.38 6ZM4.12 4.75Q5.38 4.75 5.38 6Q5.38 7.25 4.12 7.25Q2.88 7.25 2.88 6Q2.88 4.75 4.12 4.75ZM4.12 10.75Q5.38 10.75 5.38 12Q5.38 13.25 4.12 13.25Q2.88 13.25 2.88 12Q2.88 10.75 4.12 10.75ZM4.12 16.75Q5.38 16.75 5.38 18Q5.38 19.25 4.12 19.25Q2.88 19.25 2.88 18Q2.88 16.75 4.12 16.75Z", fill: "currentColor" }),
  Mention: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M12 1.88C17.59 1.88 22.12 6.41 22.12 12C22.12 15.01 20.69 16.88 18.38 16.88C17.14 16.88 16.15 16.34 15.5 15.39C13.72 17.24 10.79 17.38 8.83 15.71C6.87 14.04 6.55 11.13 8.1 9.07C9.64 7.02 12.52 6.51 14.67 7.93C14.83 7.39 15.36 7.06 15.91 7.14C16.47 7.22 16.87 7.69 16.88 8.25V12C16.88 12.87 17.03 13.6 17.31 14.06C17.56 14.46 17.88 14.62 18.38 14.62C18.87 14.62 19.19 14.46 19.44 14.06C19.72 13.6 19.88 12.87 19.88 12C19.88 7.65 16.35 4.12 12 4.12C7.65 4.12 4.12 7.65 4.12 12C4.12 16.35 7.65 19.88 12 19.88C13.64 19.88 15.41 19.37 16.63 18.56C17.14 18.22 17.84 18.36 18.19 18.88C18.53 19.39 18.39 20.09 17.87 20.44C16.28 21.49 14.09 22.12 12 22.12C6.41 22.12 1.88 17.59 1.88 12C1.88 6.41 6.41 1.88 12 1.88ZM12 14.62C13.45 14.62 14.62 13.45 14.62 12C14.62 10.55 13.45 9.38 12 9.38C10.55 9.38 9.38 10.55 9.38 12C9.38 13.45 10.55 14.62 12 14.62Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M12 2.12Q16.09 2.13 18.98 5.02Q21.87 7.91 21.88 12Q21.88 16.62 18.38 16.62Q16.45 16.62 15.53 14.98Q13.63 17.29 10.7 16.44Q7.68 15.56 7.39 12.42Q7.1 9.28 9.92 7.87Q12.61 6.52 14.88 8.38V8.25Q14.88 7.38 15.75 7.38Q16.62 7.38 16.62 8.25V12Q16.62 14.88 18.38 14.88Q20.12 14.88 20.12 12Q20.12 8.63 17.75 6.25Q15.37 3.87 12 3.87Q8.63 3.88 6.25 6.25Q3.87 8.63 3.87 12Q3.88 15.37 6.25 17.75Q8.63 20.12 12 20.12Q14.73 20.12 16.77 18.77Q17.07 18.57 17.42 18.64Q17.78 18.71 17.98 19.02Q18.46 19.74 17.73 20.23Q15.26 21.88 12 21.88Q7.91 21.88 5.02 18.98Q2.13 16.09 2.13 12Q2.12 7.91 5.02 5.02Q7.91 2.13 12 2.12ZM12 14.88Q12.87 14.88 13.48 14.61C13.95 14.34 14.34 13.95 14.61 13.48Q14.88 12.87 14.88 12Q14.88 11.13 14.61 10.52C14.34 10.05 13.95 9.66 13.48 9.39Q12.87 9.12 12 9.12Q11.13 9.12 10.52 9.39C10.05 9.66 9.66 10.05 9.39 10.52Q9.12 11.13 9.12 12Q9.12 12.87 9.39 13.48C9.66 13.95 10.05 14.34 10.52 14.61Q11.13 14.88 12 14.88Z", fill: "currentColor" }),
  Filter: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M21.75 7.12C22.37 7.12 22.88 7.63 22.88 8.25C22.88 8.87 22.37 9.38 21.75 9.38H2.25C1.63 9.38 1.12 8.87 1.12 8.25C1.12 7.63 1.63 7.12 2.25 7.12ZM19.12 12.75C19.12 13.37 18.62 13.88 18 13.88H6C5.38 13.88 4.88 13.37 4.88 12.75C4.88 12.13 5.38 11.62 6 11.62H18C18.62 11.62 19.12 12.13 19.12 12.75ZM14.25 16.12C14.87 16.12 15.38 16.63 15.38 17.25C15.38 17.87 14.87 18.38 14.25 18.38H9.75C9.13 18.38 8.62 17.87 8.62 17.25C8.62 16.63 9.13 16.12 9.75 16.12Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M21.75 7.38Q22.62 7.38 22.62 8.25Q22.62 9.12 21.75 9.12H2.25Q1.89 9.12 1.63 8.87Q1.38 8.61 1.38 8.25Q1.38 7.38 2.25 7.37ZM18.88 12.75Q18.88 13.62 18 13.62H6Q5.12 13.62 5.12 12.75Q5.12 11.88 6 11.88H18Q18.88 11.88 18.88 12.75ZM14.25 16.38Q15.12 16.38 15.12 17.25Q15.12 18.12 14.25 18.12H9.75Q8.88 18.12 8.88 17.25Q8.88 16.38 9.75 16.38Z", fill: "currentColor" }),
  Sort: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M21.8 14.95C22.24 15.39 22.24 16.11 21.8 16.55L18.05 20.3C17.83 20.51 17.55 20.63 17.25 20.63C16.95 20.63 16.66 20.51 16.45 20.3L12.7 16.55C12.26 16.1 12.26 15.39 12.7 14.95C13.14 14.51 13.86 14.51 14.3 14.95L16.12 16.78V10.5C16.12 9.88 16.63 9.38 17.25 9.38C17.87 9.38 18.38 9.88 18.38 10.5V16.78L20.2 14.95C20.41 14.74 20.7 14.62 21 14.62C21.3 14.62 21.58 14.74 21.8 14.95ZM4.5 7.12C3.88 7.12 3.38 6.62 3.38 6C3.38 5.38 3.88 4.88 4.5 4.88H16.88C17.5 4.88 18 5.38 18 6C18 6.62 17.5 7.12 16.88 7.12ZM12 12C12 12.62 11.5 13.12 10.88 13.12H4.5C3.88 13.12 3.38 12.62 3.38 12C3.38 11.38 3.88 10.88 4.5 10.88H10.88C11.5 10.88 12 11.38 12 12ZM9.38 16.88C10 16.88 10.5 17.38 10.5 18C10.5 18.62 10 19.12 9.38 19.12H4.5C3.88 19.12 3.38 18.62 3.38 18C3.38 17.38 3.88 16.88 4.5 16.88Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M21.88 15.75Q21.88 16.11 21.62 16.37L17.87 20.12Q17.61 20.38 17.25 20.38Q16.89 20.38 16.63 20.12L12.88 16.37Q12.26 15.75 12.88 15.13Q13.5 14.51 14.12 15.13L16.38 17.39V10.5Q16.38 9.62 17.25 9.62Q18.12 9.62 18.12 10.5V17.39L20.38 15.13Q20.64 14.87 21 14.87Q21.36 14.87 21.62 15.13L21.62 15.13Q21.88 15.39 21.88 15.75ZM4.5 6.88Q3.62 6.88 3.62 6Q3.62 5.12 4.5 5.12H17.25Q18.12 5.12 18.12 6Q18.12 6.88 17.25 6.88ZM12.12 12Q12.12 12.88 11.25 12.88H4.5Q3.62 12.88 3.62 12Q3.62 11.12 4.5 11.12H11.25Q12.12 11.12 12.12 12ZM9.75 17.12Q10.62 17.12 10.62 18Q10.62 18.88 9.75 18.88H4.5Q3.62 18.88 3.62 18Q3.62 17.12 4.5 17.12Z", fill: "currentColor" }),
  ArrowUpDown: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M11.3 15.7C11.51 15.92 11.63 16.2 11.63 16.5C11.63 16.8 11.51 17.09 11.3 17.3L8.3 20.3C8.08 20.51 7.8 20.63 7.5 20.63C7.2 20.63 6.91 20.51 6.7 20.3L3.7 17.3C3.26 16.86 3.26 16.14 3.7 15.7C4.14 15.26 4.86 15.26 5.3 15.7L6.38 16.78V4.5C6.38 3.88 6.88 3.38 7.5 3.38C8.12 3.38 8.62 3.88 8.62 4.5V16.78L9.7 15.7C9.92 15.49 10.2 15.37 10.5 15.37C10.8 15.37 11.09 15.49 11.3 15.7ZM20.3 6.7 20.3 6.7C20.74 7.15 20.74 7.86 20.3 8.3C19.86 8.74 19.14 8.74 18.7 8.3L17.62 7.22V19.5C17.62 20.12 17.12 20.62 16.5 20.62C15.88 20.62 15.38 20.12 15.38 19.5V7.22L14.3 8.3C13.86 8.74 13.14 8.74 12.7 8.3C12.26 7.86 12.26 7.14 12.7 6.7L15.7 3.7C15.91 3.49 16.2 3.37 16.5 3.37C16.8 3.37 17.08 3.49 17.3 3.7Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M20.12 6.88Q20.38 7.14 20.38 7.5Q20.38 7.86 20.12 8.12Q19.86 8.38 19.5 8.38Q19.14 8.38 18.88 8.12L17.38 6.61V19.5Q17.38 20.38 16.5 20.38Q15.62 20.38 15.62 19.5V6.61L14.12 8.12Q13.5 8.74 12.88 8.12Q12.26 7.5 12.88 6.88L15.88 3.88Q16.14 3.62 16.5 3.62Q16.86 3.62 17.12 3.88ZM11.12 15.88 11.12 15.88Q11.38 16.14 11.38 16.5Q11.38 16.86 11.12 17.12L8.12 20.12Q7.86 20.38 7.5 20.38Q7.14 20.38 6.88 20.12L3.88 17.12Q3.62 16.86 3.62 16.5Q3.62 16.14 3.88 15.88Q4.5 15.26 5.12 15.88L6.62 17.39V4.5Q6.62 3.62 7.5 3.62Q8.38 3.62 8.38 4.5V17.39L9.88 15.88Q10.14 15.62 10.5 15.62Q10.86 15.62 11.12 15.88Z", fill: "currentColor" }),
  ArrowRight: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M21.05 12.8 14.3 19.55C13.86 19.99 13.14 19.99 12.7 19.55C12.26 19.11 12.26 18.39 12.7 17.95L17.53 13.12H3.75C3.13 13.12 2.62 12.62 2.62 12C2.62 11.38 3.13 10.88 3.75 10.88H17.53L12.7 6.05C12.26 5.6 12.26 4.89 12.7 4.45C13.14 4.01 13.86 4.01 14.3 4.45L21.05 11.2C21.26 11.41 21.38 11.7 21.38 12C21.38 12.3 21.26 12.59 21.05 12.8Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M20.87 12.62 14.12 19.37Q13.5 19.99 12.88 19.37Q12.62 19.11 12.62 18.75Q12.62 18.39 12.88 18.13L18.14 12.88H3.75Q2.88 12.88 2.88 12Q2.88 11.12 3.75 11.12H18.14L12.88 5.87Q12.26 5.25 12.88 4.63Q13.5 4.01 14.12 4.63L20.87 11.38Q21.13 11.64 21.13 12Q21.13 12.36 20.87 12.62Z", fill: "currentColor" }),
  ArrowLeft: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M21.38 12C21.38 12.62 20.87 13.12 20.25 13.12H6.47L11.3 17.95C11.74 18.39 11.74 19.11 11.3 19.55C10.86 19.99 10.15 19.99 9.7 19.55L2.95 12.8C2.74 12.59 2.62 12.3 2.62 12C2.62 11.7 2.74 11.42 2.95 11.2L9.7 4.45C10.15 4.01 10.86 4.01 11.3 4.45C11.74 4.89 11.74 5.61 11.3 6.05L6.47 10.88H20.25C20.87 10.88 21.38 11.38 21.38 12Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M21.12 12Q21.12 12.88 20.25 12.88H5.86L11.12 18.13Q11.38 18.39 11.38 18.75Q11.38 19.11 11.12 19.37Q10.5 19.99 9.88 19.37L3.13 12.62Q2.87 12.36 2.87 12Q2.87 11.64 3.13 11.38L9.88 4.63Q10.5 4.01 11.12 4.63Q11.74 5.25 11.12 5.87L5.86 11.12H20.25Q21.12 11.12 21.12 12Z", fill: "currentColor" }),
  ArrowTop: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M19.55 11.3C19.33 11.51 19.05 11.63 18.75 11.63C18.45 11.63 18.16 11.51 17.95 11.3L13.12 6.47V20.25C13.12 20.87 12.62 21.38 12 21.38C11.38 21.38 10.88 20.87 10.88 20.25V6.47L6.05 11.3C5.61 11.74 4.89 11.74 4.45 11.3C4.01 10.86 4.01 10.14 4.45 9.7L11.2 2.95C11.41 2.74 11.7 2.62 12 2.62C12.3 2.62 12.58 2.74 12.8 2.95L19.55 9.7C19.76 9.91 19.88 10.2 19.88 10.5C19.88 10.8 19.76 11.08 19.55 11.3Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M19.37 11.12 19.37 11.12Q19.11 11.38 18.75 11.38Q18.39 11.38 18.13 11.12L12.88 5.86V20.25Q12.88 21.12 12 21.12Q11.12 21.12 11.12 20.25V5.86L5.87 11.12Q5.25 11.74 4.63 11.12Q4.01 10.5 4.63 9.88L11.38 3.13Q11.64 2.87 12 2.87Q12.36 2.87 12.62 3.13L19.37 9.88Q19.63 10.14 19.63 10.5Q19.63 10.86 19.37 11.12Z", fill: "currentColor" }),
  ArrowBottom: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M19.55 14.3 12.8 21.05C12.58 21.26 12.3 21.38 12 21.38C11.7 21.38 11.41 21.26 11.2 21.05L4.45 14.3C4.01 13.86 4.01 13.14 4.45 12.7C4.89 12.26 5.61 12.26 6.05 12.7L10.88 17.53V3.75C10.88 3.13 11.38 2.62 12 2.62C12.62 2.62 13.12 3.13 13.12 3.75V17.53L17.95 12.7C18.39 12.26 19.11 12.26 19.55 12.7C19.99 13.14 19.99 13.85 19.55 14.3Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M19.37 14.12 12.62 20.87Q12.36 21.13 12 21.13Q11.64 21.13 11.38 20.87L4.63 14.12Q4.01 13.5 4.63 12.88Q5.25 12.26 5.87 12.88L11.12 18.14V3.75Q11.12 2.88 12 2.88Q12.88 2.88 12.88 3.75V18.14L18.13 12.88Q18.39 12.62 18.75 12.62Q19.11 12.62 19.37 12.88Q19.99 13.5 19.37 14.12Z", fill: "currentColor" }),
  ArrowDropRight: () => /* @__PURE__ */ jsx("path", { d: "M17.03 12.53 9.53 20.03C9.32 20.25 8.99 20.31 8.71 20.19C8.43 20.08 8.25 19.8 8.25 19.5V4.5C8.25 4.2 8.43 3.92 8.71 3.81C8.99 3.69 9.32 3.75 9.53 3.97L17.03 11.47C17.17 11.61 17.25 11.8 17.25 12C17.25 12.2 17.17 12.39 17.03 12.53Z", fill: "currentColor" }),
  ArrowDropLeft: () => /* @__PURE__ */ jsx("path", { d: "M15.75 4.5V19.5C15.75 19.8 15.57 20.08 15.29 20.19C15.01 20.31 14.68 20.25 14.47 20.03L6.97 12.53C6.83 12.39 6.75 12.2 6.75 12C6.75 11.8 6.83 11.61 6.97 11.47L14.47 3.97C14.68 3.75 15.01 3.69 15.29 3.81C15.57 3.92 15.75 4.2 15.75 4.5Z", fill: "currentColor" }),
  ArrowDropTop: () => /* @__PURE__ */ jsx("path", { d: "M20.19 15.29C20.08 15.57 19.8 15.75 19.5 15.75H4.5C4.2 15.75 3.92 15.57 3.81 15.29C3.69 15.01 3.75 14.68 3.97 14.47L11.47 6.97C11.61 6.83 11.8 6.75 12 6.75C12.2 6.75 12.39 6.83 12.53 6.97L20.03 14.47C20.25 14.68 20.31 15.01 20.19 15.29Z", fill: "currentColor" }),
  ArrowDropBottom: () => /* @__PURE__ */ jsx("path", { d: "M20.03 9.53 12.53 17.03C12.39 17.17 12.2 17.25 12 17.25C11.8 17.25 11.61 17.17 11.47 17.03L3.97 9.53C3.75 9.32 3.69 8.99 3.81 8.71C3.92 8.43 4.2 8.25 4.5 8.25H19.5C19.8 8.25 20.08 8.43 20.19 8.71C20.31 8.99 20.25 9.32 20.03 9.53Z", fill: "currentColor" }),
  Reload: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M22.88 5.25V9.75C22.88 10.37 22.37 10.88 21.75 10.88H17.25C16.63 10.88 16.12 10.37 16.12 9.75C16.12 9.13 16.63 8.62 17.25 8.62H18.85L17.07 7C17.06 6.98 17.05 6.97 17.04 6.96C14.76 4.69 11.25 4.22 8.46 5.82C5.67 7.41 4.3 10.67 5.1 13.79C5.91 16.9 8.69 19.08 11.91 19.12H12C13.82 19.13 15.57 18.43 16.89 17.18C17.34 16.76 18.05 16.78 18.48 17.23C18.91 17.68 18.89 18.39 18.43 18.82C16.7 20.47 14.39 21.38 12 21.38H11.87C7.65 21.32 3.99 18.44 2.93 14.35C1.87 10.26 3.67 5.97 7.34 3.87C11 1.77 15.61 2.37 18.61 5.35L20.62 7.19V5.25C20.62 4.63 21.13 4.12 21.75 4.12C22.37 4.12 22.88 4.63 22.88 5.25Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M22.62 5.25V9.75Q22.62 10.62 21.75 10.62H17.25Q16.38 10.62 16.38 9.75Q16.38 8.88 17.25 8.88H19.5L17.24 6.81Q17.24 6.81 17.24 6.81L17.22 6.78Q15.07 4.64 12.04 4.62Q9 4.61 6.84 6.73Q4.67 8.86 4.63 11.89Q4.58 14.92 6.68 17.11Q8.79 19.3 11.82 19.37Q14.85 19.44 17.06 17.36Q17.7 16.76 18.3 17.4Q18.55 17.66 18.54 18.02Q18.53 18.39 18.26 18.64Q15.63 21.13 12 21.12H11.88Q4.91 21.03 3.17 14.29Q1.42 7.55 7.46 4.08Q13.5 0.62 18.44 5.53L20.88 7.76V5.25Q20.88 4.38 21.75 4.38Q22.62 4.38 22.62 5.25ZM4.51 17Q6.03 19.61 8.92 20.46C7.12 19.81 5.58 18.59 4.51 17ZM15.9 3.89Q13.27 2.42 10.35 3.15C12.23 2.8 14.17 3.06 15.9 3.89ZM5.2 6.1Q3.09 8.25 3.03 11.26C3.19 9.36 3.95 7.54 5.2 6.1Z", fill: "currentColor" }),
  Globe: (filled) => filled ? /* @__PURE__ */ jsx("path", { d: "M12 2.25C17.38 2.26 21.74 6.62 21.75 12C21.75 17.38 17.38 21.75 12 21.75C6.62 21.75 2.25 17.38 2.25 12C2.25 6.62 6.62 2.25 12 2.25ZM9.2 14.25H14.81C15.07 12.76 15.07 11.24 14.81 9.75H9.2C8.94 11.24 8.94 12.76 9.2 14.25ZM20.25 12C20.25 11.24 20.15 10.48 19.94 9.75H16.33C16.56 11.24 16.56 12.76 16.33 14.25H19.94C20.15 13.52 20.25 12.76 20.25 12ZM9.56 15.75C10.04 17.32 10.88 18.77 12 19.97C13.12 18.77 13.96 17.32 14.44 15.75ZM12 4.03C10.88 5.23 10.04 6.68 9.56 8.25H14.44C13.96 6.68 13.12 5.23 12 4.03ZM16 8.25H19.35C18.25 6.1 16.26 4.54 13.91 3.97C14.87 5.26 15.58 6.71 16 8.25ZM13.92 20.02C16.27 19.46 18.25 17.9 19.35 15.75H16.01C15.59 17.29 14.88 18.74 13.92 20.02Z", fill: "currentColor" }) : /* @__PURE__ */ jsx("path", { d: "M12 2.12Q16.09 2.13 18.98 5.02Q21.87 7.91 21.88 12Q21.88 16.09 18.98 18.98Q16.09 21.88 12 21.88Q7.91 21.88 5.02 18.98Q2.13 16.09 2.13 12Q2.12 7.91 5.02 5.02Q7.91 2.13 12 2.12ZM9.3 9.88Q8.95 12 9.3 14.12H14.7Q15.06 12 14.7 9.88H9.3ZM3.88 12Q3.87 13.08 4.16 14.12H7.53Q7.22 12 7.53 9.88H4.16Q3.87 10.92 3.88 12ZM20.12 12Q20.13 10.92 19.84 9.88H16.47Q16.78 12 16.47 14.12H19.84Q20.13 13.08 20.12 12ZM14.27 15.88H9.73Q10.44 18.08 12 19.78Q13.56 18.08 14.27 15.88ZM9.73 8.12H14.27Q13.56 5.92 12 4.22Q10.44 5.92 9.73 8.12ZM14.22 4.18Q15.5 5.99 16.1 8.12H19.14Q17.51 5.1 14.22 4.18ZM9.78 4.18Q6.49 5.1 4.86 8.12H7.9Q8.5 5.99 9.78 4.18ZM14.22 19.82Q17.51 18.9 19.14 15.88H16.1Q15.5 18.01 14.22 19.82ZM7.9 15.88H4.86Q6.49 18.9 9.78 19.82Q8.5 18.01 7.9 15.88Z", fill: "currentColor" }),
  MessageSearch: () => /* @__PURE__ */ jsx("path", { d: "M21.68 20.58 23.94 22.85Q23.95 22.85 23.95 22.85Q24.5 23.4 23.95 23.95Q23.72 24.18 23.4 24.18Q23.08 24.18 22.85 23.95L20.58 21.68Q17.1 24.26 14.2 20.95Q11.25 17.58 14.42 14.42Q17.58 11.25 20.95 14.2Q24.26 17.1 21.68 20.58ZM17.42 3.74Q18.83 3.74 18.83 5.16V11.65Q18.06 11.46 17.29 11.54V5.28H3.35V17.79L5.95 15.54Q6.16 15.36 6.45 15.35H12.18Q11.75 16.12 11.6 16.9H6.74L4.14 19.13Q4.14 19.14 4.14 19.14L4.13 19.14Q3.74 19.47 3.23 19.48Q2.91 19.47 2.63 19.34Q1.8 18.96 1.81 18.06L1.81 5.16Q1.81 3.74 3.22 3.74ZM14.57 17.8Q14.58 19.04 15.06 19.8C15.26 20.09 15.51 20.34 15.8 20.54Q16.56 21.02 17.8 21.03Q19.03 21.03 19.8 20.55C20.09 20.34 20.34 20.09 20.55 19.8Q21.03 19.03 21.03 17.8Q21.03 16.57 20.55 15.8C20.34 15.51 20.09 15.26 19.8 15.05Q19.03 14.57 17.8 14.57Q16.57 14.57 15.8 15.05C15.51 15.26 15.26 15.51 15.05 15.8Q14.58 16.57 14.57 17.8ZM6.97 9.03Q6.97 8.26 7.74 8.26H12.9Q13.67 8.26 13.67 9.03Q13.67 9.8 12.9 9.8H7.74Q6.97 9.8 6.97 9.03ZM6.97 11.61Q6.97 10.84 7.74 10.84H12.9Q13.67 10.84 13.67 11.61Q13.67 12.38 12.9 12.38H7.74Q6.97 12.38 6.97 11.61ZM18.79 15.9Q18.6 16.9 17.42 16.9H15.88Q15.94 16.65 16.05 16.47Q16.23 16.23 16.47 16.05Q16.94 15.77 17.8 15.77Q18.39 15.77 18.79 15.9ZM13.34 16.63Q12.99 17.64 13.27 18.66C13.14 17.99 13.17 17.3 13.34 16.63ZM18.66 13.27Q17.64 12.99 16.63 13.34C17.3 13.17 17.99 13.14 18.66 13.27ZM16.35 22.17Q17.32 22.58 18.37 22.37C17.69 22.45 17 22.38 16.35 22.17ZM22.37 18.37Q22.58 17.32 22.17 16.35C22.38 17 22.45 17.69 22.37 18.37Z", fill: "currentColor" }),
  RoomJump: () => /* @__PURE__ */ jsx("path", { d: "M18.06 6.97Q18.83 6.97 18.83 7.74Q18.83 8.51 18.06 8.51H14.01L13.35 12.13H16.77Q17.54 12.13 17.54 12.9Q17.54 13.67 16.77 13.67H13.07L12.37 17.55Q12.25 18.18 11.61 18.18Q11.54 18.19 11.47 18.17Q10.71 18.03 10.85 17.28L11.51 13.67H7.91L7.21 17.55Q7.09 18.18 6.45 18.18Q6.38 18.19 6.31 18.17Q5.55 18.03 5.69 17.28L6.35 13.67H2.58Q1.81 13.67 1.81 12.9Q1.81 12.13 2.58 12.13H6.63L7.29 8.51H3.87Q3.1 8.51 3.1 7.74Q3.1 6.97 3.87 6.97H7.57L8.27 3.09Q8.42 2.34 9.17 2.48Q9.91 2.61 9.79 3.36L9.13 6.97H12.73L13.43 3.09Q13.58 2.34 14.33 2.48Q15.07 2.61 14.95 3.36L14.29 6.97ZM23.55 19.15 19.95 22.75Q19.4 23.3 18.85 22.75Q18.62 22.52 18.62 22.2Q18.62 21.88 18.85 21.65L21.13 19.38H14.2Q13.43 19.38 13.43 18.6Q13.43 17.83 14.2 17.83H21.13L18.85 15.55Q18.3 15 18.85 14.45Q19.4 13.9 19.95 14.45L23.55 18.05Q23.78 18.28 23.78 18.6Q23.78 18.92 23.55 19.15ZM12.45 8.51H8.85L8.19 12.13H11.79Z", fill: "currentColor" })
};
const Checkbox_css_ts_vanilla = "";
var Checkbox$1 = createRuntimeFn({ defaultClassName: "_1ke4j9q2 _1mqalmd1 _1mqalmd0", variantClassNames: { size: { "50": "cpipac7", "100": "cpipac8", "200": "cpipac9", "300": "cpipaca", "400": "cpipacb", "500": "cpipacc", "600": "cpipacd", Inherit: "cpipac6" }, variant: { Primary: "_1ke4j9qb", Secondary: "_1ke4j9qc", Success: "_1ke4j9qd", Warning: "_1ke4j9qe", Critical: "_1ke4j9qf" } }, defaultVariants: { size: "400", variant: "Secondary" }, compoundVariants: [] });
var CheckboxIcon = "_1ke4j9qh";
var CheckboxInput = "_1ke4j9qg _1mqalmd1 _1mqalmd0 _1bugis90 _1bugis91";
const Checkbox = forwardRef(
  ({ className, variant, size, style, ...props }, ref) => /* @__PURE__ */ jsxs("span", { className: classNames(Checkbox$1({ variant, size }), className), style, children: [
    /* @__PURE__ */ jsx("input", { className: CheckboxInput, type: "checkbox", ...props, ref }),
    /* @__PURE__ */ jsx(Icon, { className: CheckboxIcon, "aria-hidden": true, size, src: Icons.Check })
  ] })
);
const Chip_css_ts_vanilla = "";
var Chip$1 = createRuntimeFn({ defaultClassName: "_1bv8u1w6 _1mqalmd1 _1mqalmd0 _1bugis90 _1bugis91", variantClassNames: { variant: { Background: "_1bv8u1w7", Surface: "_1bv8u1w8", SurfaceVariant: "_1bv8u1w9", Primary: "_1bv8u1wa", Secondary: "_1bv8u1wb", Success: "_1bv8u1wc", Warning: "_1bv8u1wd", Critical: "_1bv8u1we" }, size: { "400": "_1bv8u1wf", "500": "_1bv8u1wg" }, fill: { Soft: "_1bv8u1wh", None: "_1bv8u1wi" }, outlined: { true: "_1bv8u1wj" }, radii: { "0": "cpipac1", "300": "cpipac2", "400": "cpipac3", "500": "cpipac4", Inherit: "cpipac0", Pill: "cpipac5" } }, defaultVariants: { variant: "Surface", fill: "Soft", size: "400", radii: "400" }, compoundVariants: [] });
const Chip = as(
  ({
    as: AsChip = "button",
    className,
    variant,
    fill,
    size,
    outlined,
    radii,
    before,
    after,
    children,
    ...props
  }, ref) => /* @__PURE__ */ jsxs(
    AsChip,
    {
      className: classNames(
        Chip$1({
          variant,
          fill,
          size,
          outlined,
          radii
        }),
        className
      ),
      "data-ui-before": before ? true : void 0,
      "data-ui-after": after ? true : void 0,
      ...props,
      ref,
      children: [
        before,
        children,
        after
      ]
    }
  )
);
const Dialog_css_ts_vanilla = "";
var Dialog$1 = createRuntimeFn({ defaultClassName: "_5z5e2h1 _1mqalmd1 _1mqalmd0", variantClassNames: { variant: { Background: "_5z5e2h2", Surface: "_5z5e2h3", SurfaceVariant: "_5z5e2h4", Primary: "_5z5e2h5", Secondary: "_5z5e2h6", Success: "_5z5e2h7", Warning: "_5z5e2h8", Critical: "_5z5e2h9" } }, defaultVariants: { variant: "Surface" }, compoundVariants: [] });
const Dialog = as(
  ({ as: AsDialog = "div", className, variant, ...props }, ref) => /* @__PURE__ */ jsx(AsDialog, { className: classNames(Dialog$1({ variant }), className), ...props, ref })
);
const Header_css_ts_vanilla = "";
var Header$1 = createRuntimeFn({ defaultClassName: "hru6be0 _1mqalmd1 _1mqalmd0", variantClassNames: { variant: { Background: "hru6be1", Surface: "hru6be2", SurfaceVariant: "hru6be3", Primary: "hru6be4", Secondary: "hru6be5", Success: "hru6be6", Warning: "hru6be7", Critical: "hru6be8" }, size: { "300": "hru6be9", "400": "hru6bea", "500": "hru6beb", "600": "hru6bec", "700": "hru6bed" } }, defaultVariants: { variant: "Surface", size: "400" }, compoundVariants: [] });
const Header = as(
  ({ as: AsHeader = "header", className, variant, size, ...props }, ref) => /* @__PURE__ */ jsx(
    AsHeader,
    {
      className: classNames(Header$1({ variant, size }), className),
      ...props,
      ref
    }
  )
);
const IconButton_css_ts_vanilla = "";
var IconButton$1 = createRuntimeFn({ defaultClassName: "brs7ce5 _1mqalmd1 _1mqalmd0 _1bugis90 _1bugis91", variantClassNames: { size: { "300": "brs7ce6", "400": "brs7ce7", "500": "brs7ce8", "600": "brs7ce9" }, variant: { Background: "brs7cea", Surface: "brs7ceb", SurfaceVariant: "brs7cec", Primary: "brs7ced", Secondary: "brs7cee", Success: "brs7cef", Warning: "brs7ceg", Critical: "brs7ceh" }, fill: { Soft: "brs7cei", None: "brs7cej" }, outlined: { true: "brs7cek" }, radii: { "0": "cpipac1", "300": "cpipac2", "400": "cpipac3", "500": "cpipac4", Inherit: "cpipac0", Pill: "cpipac5" } }, defaultVariants: { size: "400", variant: "Surface", fill: "Soft", radii: "400" }, compoundVariants: [] });
const IconButton = as(
  ({ as: AsIconButton = "button", className, size, variant, fill, radii, outlined, ...props }, ref) => /* @__PURE__ */ jsx(
    AsIconButton,
    {
      className: classNames(IconButton$1({ variant, fill, size, radii, outlined }), className),
      ...props,
      ref
    }
  )
);
const Input_css_ts_vanilla = "";
var Input$1 = createRuntimeFn({ defaultClassName: "_1rrvnjm8 _1mqalmd1 _1mqalmd0", variantClassNames: { variant: { Background: "_1rrvnjm9", Surface: "_1rrvnjma", SurfaceVariant: "_1rrvnjmb", Primary: "_1rrvnjmc", Secondary: "_1rrvnjmd", Success: "_1rrvnjme", Warning: "_1rrvnjmf", Critical: "_1rrvnjmg" }, size: { "300": "_1rrvnjmh", "400": "_1rrvnjmi", "500": "_1rrvnjmj" }, outlined: { true: "_1rrvnjmk" }, radii: { "0": "cpipac1", "300": "cpipac2", "400": "cpipac3", "500": "cpipac4", Inherit: "cpipac0", Pill: "cpipac5" } }, defaultVariants: { variant: "Background", size: "400", radii: "400" }, compoundVariants: [] });
var InputInput = "_1rrvnjmr _1mqalmd1 _1mqalmd0 _1bugis91";
var InputPlaceholder = "_1rrvnjmu _1mqalmd1 _1mqalmd0";
var InputPlaceholderField = "_1rrvnjms _1mqalmd1 _1mqalmd0";
var InputPlaceholderInput = "_1rrvnjmt";
function PlaceholderField({ placeholder, className, style, children }) {
  return /* @__PURE__ */ jsxs("span", { className: classNames(InputPlaceholderField, className), style, children: [
    children,
    placeholder && /* @__PURE__ */ jsx("span", { "aria-hidden": true, className: InputPlaceholder, children: placeholder })
  ] });
}
const placeholderInputClass = InputPlaceholderInput;
const Input = forwardRef(
  ({
    className,
    style,
    variant,
    size,
    inputSize = 1,
    outlined,
    radii,
    before,
    after,
    drawnPlaceholder,
    ...props
  }, ref) => {
    const input = /* @__PURE__ */ jsx(
      "input",
      {
        className: classNames(InputInput, drawnPlaceholder && InputPlaceholderInput),
        size: inputSize,
        ...props,
        ref
      }
    );
    return /* @__PURE__ */ jsxs(
      "div",
      {
        className: classNames(Input$1({ variant, size, outlined, radii }), className),
        style,
        "data-ui-before": before ? true : void 0,
        "data-ui-after": after ? true : void 0,
        children: [
          before,
          drawnPlaceholder ? /* @__PURE__ */ jsx(PlaceholderField, { placeholder: props.placeholder, children: input }) : input,
          after
        ]
      }
    );
  }
);
const Line_css_ts_vanilla = "";
var Line$1 = createRuntimeFn({ defaultClassName: "_1yan8dd1 _1mqalmd1 _1mqalmd0", variantClassNames: { variant: { Inherit: "_1yan8dd2", Background: "_1yan8dd3", Surface: "_1yan8dd4", SurfaceVariant: "_1yan8dd5", Primary: "_1yan8dd6", Secondary: "_1yan8dd7", Success: "_1yan8dd8", Warning: "_1yan8dd9", Critical: "_1yan8dda" }, direction: { Horizontal: "_1yan8ddb", Vertical: "_1yan8ddc" }, size: { "300": "_1yan8ddd", "400": "_1yan8dde", "500": "_1yan8ddf", "600": "_1yan8ddg", "700": "_1yan8ddh" } }, defaultVariants: { variant: "Surface", direction: "Horizontal", size: "400" }, compoundVariants: [] });
const Line = as(
  ({ as: AsLine = "div", className, variant, direction, size, ...props }, ref) => /* @__PURE__ */ jsx(
    AsLine,
    {
      className: classNames(Line$1({ variant, direction, size }), className),
      ...props,
      ref
    }
  )
);
const MenuItem_css_ts_vanilla = "";
var MenuItem$1 = createRuntimeFn({ defaultClassName: "_13tt0gb6 _1mqalmd1 _1mqalmd0 _1bugis90 _1bugis91", variantClassNames: { variant: { Background: "_13tt0gb7", Surface: "_13tt0gb8", SurfaceVariant: "_13tt0gb9", Primary: "_13tt0gba", Secondary: "_13tt0gbb", Success: "_13tt0gbc", Warning: "_13tt0gbd", Critical: "_13tt0gbe" }, fill: { Soft: "_13tt0gbf", None: "_13tt0gbg" }, size: { "300": "_13tt0gbh", "400": "_13tt0gbi" }, radii: { "0": "cpipac1", "300": "cpipac2", "400": "cpipac3", "500": "cpipac4", Inherit: "cpipac0", Pill: "cpipac5" } }, defaultVariants: { variant: "Surface", fill: "Soft", size: "400", radii: "0" }, compoundVariants: [] });
const MenuItem = as(
  ({
    as: AsMenuItem = "button",
    className,
    variant,
    fill,
    size,
    radii,
    before,
    after,
    children,
    ...props
  }, ref) => /* @__PURE__ */ jsxs(
    AsMenuItem,
    {
      className: classNames(MenuItem$1({ variant, fill, size, radii }), className),
      "data-ui-before": before ? true : void 0,
      "data-ui-after": after ? true : void 0,
      ...props,
      ref,
      children: [
        before,
        children,
        after
      ]
    }
  )
);
const Menu_css_ts_vanilla = "";
var Menu$1 = createRuntimeFn({ defaultClassName: "_1fptcza0 _1mqalmd1 _1mqalmd0", variantClassNames: { variant: { Background: "_1fptcza1", Surface: "_1fptcza2", SurfaceVariant: "_1fptcza3", Primary: "_1fptcza4", Secondary: "_1fptcza5", Success: "_1fptcza6", Warning: "_1fptcza7", Critical: "_1fptcza8" } }, defaultVariants: { variant: "Surface" }, compoundVariants: [] });
const Menu = as(
  ({ as: AsMenu = "div", className, variant, ...props }, ref) => /* @__PURE__ */ jsx(AsMenu, { className: classNames(Menu$1({ variant }), className), ...props, ref })
);
const Modal_css_ts_vanilla = "";
var Modal$1 = createRuntimeFn({ defaultClassName: "_1fc5sz51 _1mqalmd1 _1mqalmd0", variantClassNames: { variant: { Background: "_1fc5sz52", Surface: "_1fc5sz53", SurfaceVariant: "_1fc5sz54", Primary: "_1fc5sz55", Secondary: "_1fc5sz56", Success: "_1fc5sz57", Warning: "_1fc5sz58", Critical: "_1fc5sz59" }, size: { "300": "_1fc5sz5a", "400": "_1fc5sz5b", "500": "_1fc5sz5c" }, flexHeight: { true: "_1fc5sz5d" } }, defaultVariants: { variant: "Surface", size: "400" }, compoundVariants: [] });
const Modal = as(
  ({ as: AsModal = "div", className, variant, size, flexHeight, ...props }, ref) => /* @__PURE__ */ jsx(
    AsModal,
    {
      className: classNames(Modal$1({ variant, size, flexHeight }), className),
      ...props,
      ref
    }
  )
);
const Overlay_css_ts_vanilla = "";
var Overlay$1 = "_1oc5jl80 _1mqalmd1 _1mqalmd0";
var OverlayBackdrop$1 = "_1oc5jl82 _1mqalmd1 _1mqalmd0";
var OverlayCenter$1 = "_1oc5jl83 _1mqalmd1 _1mqalmd0";
const Portal = ({ container, children }) => /* @__PURE__ */ jsx(Fragment, { children: createPortal(children, container ?? document.body) });
const OverlayContainerContext = createContext(void 0);
const OverlayContainerProvider = OverlayContainerContext.Provider;
const useOverlayContainer = () => {
  const container = useContext(OverlayContainerContext);
  return container;
};
const Overlay = as(
  ({ as: AsOverlay = "div", className, open, container, backdrop, children, ...props }, ref) => {
    const contextContainer = useOverlayContainer();
    return /* @__PURE__ */ jsx(Portal, { container: container ?? contextContainer, children: open ? /* @__PURE__ */ jsxs(AsOverlay, { className: classNames(Overlay$1, className), ...props, ref, children: [
      backdrop,
      children
    ] }) : null });
  }
);
const OverlayBackdrop = as(
  ({ as: AsOverlayBackdrop = "div", className, ...props }, ref) => /* @__PURE__ */ jsx(
    AsOverlayBackdrop,
    {
      className: classNames(OverlayBackdrop$1, className),
      ...props,
      ref
    }
  )
);
const OverlayCenter = as(
  ({ as: AsOverlayCenter = "div", className, ...props }, ref) => /* @__PURE__ */ jsx(AsOverlayCenter, { className: classNames(OverlayCenter$1, className), ...props, ref })
);
const PopOut_css_ts_vanilla = "";
var PopOut$1 = "_1v6ozra0";
var PopOutContainer = "_1v6ozra1";
const PopOutContainerContext = createContext(void 0);
const PopOutContainerProvider = PopOutContainerContext.Provider;
const usePopOutContainer = () => {
  const container = useContext(PopOutContainerContext);
  return container;
};
const PopOut = as(
  ({
    as: AsPopOut = "div",
    className,
    anchor,
    position = "Bottom",
    align = "Center",
    offset = 10,
    alignOffset = 0,
    content,
    children,
    container,
    ...props
  }, ref) => {
    const baseRef = useRef(null);
    const contextContainer = usePopOutContainer();
    const positionPopOut = useCallback(() => {
      const baseEl = baseRef.current;
      if (!baseEl || !anchor)
        return;
      const pCSS = getRelativeFixedPosition(
        anchor,
        baseEl.getBoundingClientRect(),
        position,
        align,
        offset,
        alignOffset
      );
      baseEl.style.top = pCSS.top ?? "unset";
      baseEl.style.bottom = pCSS.bottom ?? "unset";
      baseEl.style.left = pCSS.left ?? "unset";
      baseEl.style.right = pCSS.right ?? "unset";
    }, [anchor, position, align, offset, alignOffset]);
    useEffect(() => {
      window.addEventListener("resize", positionPopOut);
      return () => {
        window.removeEventListener("resize", positionPopOut);
      };
    }, [positionPopOut]);
    useLayoutEffect(() => {
      positionPopOut();
    }, [positionPopOut]);
    return /* @__PURE__ */ jsxs(Fragment, { children: [
      children,
      anchor && /* @__PURE__ */ jsx(Portal, { container: container ?? contextContainer, children: /* @__PURE__ */ jsx(AsPopOut, { className: classNames(PopOut$1, className), ...props, ref, children: /* @__PURE__ */ jsx("div", { ref: baseRef, className: PopOutContainer, children: content }) }) })
    ] });
  }
);
const ProgressBar_css_ts_vanilla = "";
var ProgressBar$1 = createRuntimeFn({ defaultClassName: "w2djj94 _1mqalmd1 _1mqalmd0 _1bugis91", variantClassNames: { size: { "300": "w2djj95", "400": "w2djj96", "500": "w2djj97" }, variant: { Primary: "w2djj98", Secondary: "w2djj99", Success: "w2djj9a", Warning: "w2djj9b", Critical: "w2djj9c" }, fill: { Solid: "w2djj9d", Soft: "w2djj9e", None: "w2djj9f" }, radii: { "0": "cpipac1", "300": "cpipac2", "400": "cpipac3", "500": "cpipac4", Inherit: "cpipac0", Pill: "cpipac5" }, outlined: { true: "w2djj9m" } }, defaultVariants: { variant: "Secondary", size: "400", fill: "Soft", radii: "Pill" }, compoundVariants: [] });
var ProgressBarFill = "w2djj9n _1mqalmd1 _1mqalmd0";
const ProgressBar = as(
  ({
    as: AsProgressBar = "span",
    className,
    variant,
    size,
    fill,
    radii,
    outlined,
    value,
    min = 0,
    max,
    ...props
  }, ref) => /* @__PURE__ */ jsx(
    AsProgressBar,
    {
      className: classNames(ProgressBar$1({ variant, size, fill, radii, outlined }), className),
      role: "progressbar",
      "aria-valuenow": value,
      "aria-valuemin": min,
      "aria-valuemax": max,
      ...props,
      ref,
      children: /* @__PURE__ */ jsx("span", { className: ProgressBarFill, style: { width: `${percent(min, max, value)}%` } })
    }
  )
);
const RadioButton_css_ts_vanilla = "";
var RadioButton$1 = createRuntimeFn({ defaultClassName: "_1agxj9w0 _1mqalmd1 _1mqalmd0 _1bugis90 _1bugis91", variantClassNames: { variant: { Primary: "_1agxj9w1", Secondary: "_1agxj9w2", Success: "_1agxj9w3", Warning: "_1agxj9w4", Critical: "_1agxj9w5" }, size: { "50": "cpipac7", "100": "cpipac8", "200": "cpipac9", "300": "cpipaca", "400": "cpipacb", "500": "cpipacc", "600": "cpipacd", Inherit: "cpipac6" } }, defaultVariants: { variant: "Secondary", size: "400" }, compoundVariants: [] });
const RadioButton = forwardRef(
  ({ className, variant, size, ...props }, ref) => /* @__PURE__ */ jsx(
    "input",
    {
      className: classNames(RadioButton$1({ variant, size }), className),
      ...props,
      type: "radio",
      ref
    }
  )
);
const Scroll_css_ts_vanilla = "";
var Scroll$1 = createRuntimeFn({ defaultClassName: "_4yxtfd2 _1mqalmd1 _1mqalmd0", variantClassNames: { variant: { Background: "_4yxtfd3", Surface: "_4yxtfd4", SurfaceVariant: "_4yxtfd5", Primary: "_4yxtfd6", Secondary: "_4yxtfd7", Success: "_4yxtfd8", Warning: "_4yxtfd9", Critical: "_4yxtfda" }, visibility: { Always: "_4yxtfdb", Hover: "_4yxtfdc" }, hideTrack: { true: "_4yxtfdd" }, size: { "0": "_4yxtfde", "300": "_4yxtfdf", "400": "_4yxtfdg" }, direction: { Horizontal: "_4yxtfdh", Vertical: "_4yxtfdi", Both: "_4yxtfdj" } }, defaultVariants: { variant: "Surface", visibility: "Always", size: "400", direction: "Vertical" }, compoundVariants: [[{ direction: "Horizontal", size: "300" }, "_4yxtfdk"], [{ direction: "Horizontal", size: "400" }, "_4yxtfdl"], [{ direction: "Vertical", size: "300" }, "_4yxtfdm"], [{ direction: "Vertical", size: "400" }, "_4yxtfdn"], [{ direction: "Both", size: "300" }, "_4yxtfdo"], [{ direction: "Both", size: "400" }, "_4yxtfdp"]] });
const Scroll = as(
  ({ as: AsScroll = "div", className, variant, visibility, hideTrack, size, direction, ...props }, ref) => {
    const scrollLocalRef = useRef();
    useLayoutEffect(() => {
      if (scrollLocalRef.current) {
        const $scroll = scrollLocalRef.current;
        if (size === "0") {
          $scroll.setAttribute("data-x-scrollbar-width", "0");
          $scroll.setAttribute("data-y-scrollbar-width", "0");
        } else {
          const xScrollbarWidth = $scroll.offsetHeight - $scroll.clientHeight;
          const yScrollbarWidth = $scroll.offsetWidth - $scroll.clientWidth;
          $scroll.setAttribute("data-x-scrollbar-width", `${xScrollbarWidth}`);
          $scroll.setAttribute("data-y-scrollbar-width", `${yScrollbarWidth}`);
        }
      }
    }, [size]);
    return /* @__PURE__ */ jsx(
      AsScroll,
      {
        className: classNames(
          Scroll$1({
            variant,
            visibility,
            hideTrack,
            size,
            direction
          }),
          className
        ),
        ...props,
        ref: (r) => {
          if (r)
            scrollLocalRef.current = r;
          if (ref) {
            if ("current" in ref) {
              const propRef = ref;
              propRef.current = r;
            }
            if (typeof ref === "function") {
              ref(r);
            }
          }
        }
      }
    );
  }
);
const Spinner_css_ts_vanilla = "";
var Spinner$1 = createRuntimeFn({ defaultClassName: "_31czpk7 _1mqalmd1 _1mqalmd0", variantClassNames: { size: { "50": "cpipac7", "100": "cpipac8", "200": "cpipac9", "300": "cpipaca", "400": "cpipacb", "500": "cpipacc", "600": "cpipacd", Inherit: "cpipac6" }, variant: { Primary: "_31czpkg", Secondary: "_31czpkh", Success: "_31czpki", Warning: "_31czpkj", Critical: "_31czpkk" }, fill: { Solid: "_31czpkl", Soft: "_31czpkm" } }, defaultVariants: { size: "400", variant: "Secondary", fill: "Soft" }, compoundVariants: [] });
var SpinnerInner = "_31czpkp";
var SpinnerOuter = "_31czpko";
var SpinnerSvg$1 = "_31czpkn _1mqalmd1 _1mqalmd0";
const SpinnerSvg = () => /* @__PURE__ */ jsxs(
  "svg",
  {
    className: SpinnerSvg$1,
    viewBox: "0 0 24 24",
    fill: "none",
    xmlns: "http://www.w3.org/2000/svg",
    children: [
      /* @__PURE__ */ jsx(
        "path",
        {
          className: SpinnerOuter,
          d: "M5.98986 18.0104C7.52806 19.5486 9.65306 20.5 12.0003 20.5C16.6947 20.5 20.5003 16.6944 20.5003 12C20.5003 7.30558 16.6947 3.5 12.0003 3.5C9.65306 3.5 7.52806 4.45139 5.98986 5.98959L4.9292 4.92893C6.73884 3.11929 9.23884 2 12.0003 2C17.5231 2 22.0003 6.47715 22.0003 12C22.0003 17.5228 17.5231 22 12.0003 22C9.23884 22 6.73884 20.8807 4.9292 19.0711L5.98986 18.0104Z"
        }
      ),
      /* @__PURE__ */ jsx(
        "path",
        {
          className: SpinnerInner,
          d: "M4.92908 19.0711C3.1204 17.2624 2.00134 14.7641 2.00015 12.0044L2.00015 11.9956C2.00134 9.23593 3.1204 6.73763 4.92909 4.92896L5.98975 5.98962C4.45155 7.52781 3.50015 9.65281 3.50015 12C3.50015 14.3472 4.45155 16.4722 5.98975 18.0104L4.92908 19.0711Z"
        }
      )
    ]
  }
);
const Spinner = as(
  ({ as: AsSpinner = "span", className, size, variant, fill, ...props }, ref) => /* @__PURE__ */ jsx(
    AsSpinner,
    {
      className: classNames(Spinner$1({ size, variant, fill }), className),
      ...props,
      ref,
      children: /* @__PURE__ */ jsx(SpinnerSvg, {})
    }
  )
);
const Switch_css_ts_vanilla = "";
var Switch$1 = createRuntimeFn({ defaultClassName: "_1mqalmd1 _1mqalmd0 _1gp7uix2 _1bugis90 _1bugis91", variantClassNames: { variant: { Primary: "_1gp7uix4", Secondary: "_1gp7uix5", Success: "_1gp7uix6", Warning: "_1gp7uix7", Critical: "_1gp7uix8" } }, defaultVariants: { variant: "Primary" }, compoundVariants: [] });
var SwitchThumb = "_1gp7uix9 _1mqalmd1 _1mqalmd0";
const Switch = forwardRef(
  ({ className, variant, value = false, onChange, ...props }, ref) => {
    const handleClick = () => onChange == null ? void 0 : onChange(!value);
    return /* @__PURE__ */ jsx(
      "button",
      {
        className: classNames(Switch$1({ variant }), className),
        role: "switch",
        type: "button",
        "aria-checked": value,
        onClick: handleClick,
        ...props,
        ref,
        children: /* @__PURE__ */ jsx("span", { className: SwitchThumb, "aria-hidden": true, children: /* @__PURE__ */ jsx(Icon, { src: Icons.Check, size: "100" }) })
      }
    );
  }
);
const Text_css_ts_vanilla = "";
var Text$1 = createRuntimeFn({ defaultClassName: "_1xny9xl0 _1mqalmd1 _1mqalmd0", variantClassNames: { size: { Inherit: "_1xny9xl1", D400: "_1xny9xl2", H1: "_1xny9xl3", H2: "_1xny9xl4", H3: "_1xny9xl5", H4: "_1xny9xl6", H5: "_1xny9xl7", H6: "_1xny9xl8", T500: "_1xny9xl9", T400: "_1xny9xla", T300: "_1xny9xlb", T200: "_1xny9xlc", B500: "_1xny9xld", B400: "_1xny9xle", B300: "_1xny9xlf", L400: "_1xny9xlg", O400: "_1xny9xlh", C400: "_1xny9xli" }, align: { Left: "_1xny9xlj", Center: "_1xny9xlk", Right: "_1xny9xll", Justify: "_1xny9xlm" }, truncate: { true: "_1xny9xln" }, priority: { "300": "_1xny9xlo", "400": "_1xny9xlp", "500": "_1xny9xlq", Inherit: "_1xny9xlr", Initial: "_1xny9xls" } }, defaultVariants: { size: "T400", priority: "Inherit" }, compoundVariants: [] });
const Text = as(
  ({ as: AsText = "p", className, size, truncate, align, priority, ...props }, ref) => /* @__PURE__ */ jsx(
    AsText,
    {
      className: classNames(Text$1({ size, truncate, align, priority }), className),
      ...props,
      ref
    }
  )
);
const TextArea_css_ts_vanilla = "";
var TextArea$1 = createRuntimeFn({ defaultClassName: "ay20pp9 _1mqalmd1 _1mqalmd0 _1bugis91", variantClassNames: { variant: { Background: "ay20ppa", Surface: "ay20ppb", SurfaceVariant: "ay20ppc", Primary: "ay20ppd", Secondary: "ay20ppe", Success: "ay20ppf", Warning: "ay20ppg", Critical: "ay20pph" }, size: { "300": "ay20ppi", "400": "ay20ppj", "500": "ay20ppk" }, outlined: { true: "ay20ppl" }, radii: { "0": "cpipac1", "300": "cpipac2", "400": "cpipac3", "500": "cpipac4", Inherit: "cpipac0", Pill: "cpipac5" }, resize: { Vertical: "ay20pps", Horizontal: "ay20ppt", Both: "ay20ppu", None: "ay20ppv", Block: "ay20ppw", Inline: "ay20ppx" } }, defaultVariants: { variant: "Background", size: "400", radii: "400", resize: "Vertical" }, compoundVariants: [] });
const TextArea = forwardRef(({ className, variant, size, outlined, radii, resize, ...props }, ref) => /* @__PURE__ */ jsx(
  "textarea",
  {
    className: classNames(TextArea$1({ variant, size, outlined, radii, resize }), className),
    ...props,
    ref
  }
));
const Tooltip_css_ts_vanilla = "";
var Tooltip$1 = createRuntimeFn({ defaultClassName: "_6plmi21 _1mqalmd1 _1mqalmd0", variantClassNames: { variant: { Background: "_6plmi22", Surface: "_6plmi23", SurfaceVariant: "_6plmi24", Primary: "_6plmi25", Secondary: "_6plmi26", Success: "_6plmi27", Warning: "_6plmi28", Critical: "_6plmi29" }, radii: { "0": "cpipac1", "300": "cpipac2", "400": "cpipac3", "500": "cpipac4", Inherit: "cpipac0", Pill: "cpipac5" } }, defaultVariants: { variant: "Surface", radii: "400" }, compoundVariants: [] });
var TooltipProvider$1 = "_6plmi2g";
const TooltipContainerContext = createContext(void 0);
const TooltipContainerProvider = TooltipContainerContext.Provider;
const useTooltipContainer = () => {
  const container = useContext(TooltipContainerContext);
  return container;
};
const Tooltip = as(
  ({ as: AsTooltip = "div", className, variant, radii, ...props }, ref) => /* @__PURE__ */ jsx(
    AsTooltip,
    {
      className: classNames(Tooltip$1({ variant, radii }), className),
      ...props,
      ref
    }
  )
);
const useTooltip = (position, align, offset, alignOffset, delay) => {
  const triggerRef = useRef(null);
  const baseRef = useRef(null);
  const [open, setOpen] = useState(false);
  const positionTooltip = useCallback(() => {
    const anchor = triggerRef.current;
    const baseEl = baseRef.current;
    if (!anchor)
      return;
    if (!baseEl)
      return;
    const tooltipCss = getRelativeFixedPosition(
      anchor.getBoundingClientRect(),
      baseEl.getBoundingClientRect(),
      position,
      align,
      offset,
      alignOffset
    );
    baseEl.style.top = tooltipCss.top ?? "unset";
    baseEl.style.bottom = tooltipCss.bottom ?? "unset";
    baseEl.style.left = tooltipCss.left ?? "unset";
    baseEl.style.right = tooltipCss.right ?? "unset";
  }, [position, align, offset, alignOffset]);
  useEffect(() => {
    const trigger = triggerRef.current;
    let timeoutId;
    const openTooltip = (evt) => {
      if (timeoutId)
        return;
      if (evt.type === "focus")
        setOpen(true);
      else
        timeoutId = window.setTimeout(() => setOpen(true), delay);
    };
    const closeTooltip = () => {
      clearTimeout(timeoutId);
      timeoutId = void 0;
      setOpen(false);
    };
    const onKeyDown = (evt) => {
      if (evt.key === "Escape" && document.activeElement === trigger) {
        evt.preventDefault();
        clearTimeout(timeoutId);
        setOpen(false);
      }
    };
    trigger == null ? void 0 : trigger.addEventListener("mouseenter", openTooltip);
    trigger == null ? void 0 : trigger.addEventListener("mouseleave", closeTooltip);
    trigger == null ? void 0 : trigger.addEventListener("focus", openTooltip);
    trigger == null ? void 0 : trigger.addEventListener("blur", closeTooltip);
    document.addEventListener("keydown", onKeyDown);
    trigger == null ? void 0 : trigger.addEventListener("click", closeTooltip);
    return () => {
      clearTimeout(timeoutId);
      trigger == null ? void 0 : trigger.removeEventListener("mouseenter", openTooltip);
      trigger == null ? void 0 : trigger.removeEventListener("mouseleave", closeTooltip);
      trigger == null ? void 0 : trigger.removeEventListener("focus", openTooltip);
      trigger == null ? void 0 : trigger.removeEventListener("blur", closeTooltip);
      document.removeEventListener("keydown", onKeyDown);
      trigger == null ? void 0 : trigger.removeEventListener("click", closeTooltip);
    };
  }, [position, align, offset, alignOffset, delay]);
  useLayoutEffect(() => {
    if (open)
      positionTooltip();
  }, [open, positionTooltip]);
  const handleTriggerRef = useCallback((element) => {
    triggerRef.current = element;
  }, []);
  const handleBaseRef = useCallback((element) => {
    baseRef.current = element;
  }, []);
  return {
    triggerRef: handleTriggerRef,
    baseRef: handleBaseRef,
    open
  };
};
const TooltipProvider = as(
  ({
    as: AsTooltipProvider = "div",
    className,
    position = "Top",
    align = "Center",
    offset = 10,
    alignOffset = 0,
    delay = 200,
    tooltip,
    children,
    container,
    ...props
  }, ref) => {
    const contextContainer = useTooltipContainer();
    const { open, triggerRef, baseRef } = useTooltip(position, align, offset, alignOffset, delay);
    return /* @__PURE__ */ jsxs(Fragment, { children: [
      children(triggerRef),
      open && /* @__PURE__ */ jsx(Portal, { container: container ?? contextContainer, children: /* @__PURE__ */ jsx(
        AsTooltipProvider,
        {
          role: "tooltip",
          className: classNames(TooltipProvider$1, className),
          ...props,
          ref: (instance) => {
            baseRef(instance);
            if (ref) {
              if (typeof ref === "function")
                ref(instance);
              else
                ref.current = instance;
            }
          },
          children: tooltip
        }
      ) })
    ] });
  }
);
export {
  Avatar,
  AvatarFallback,
  AvatarImage,
  Badge,
  Box,
  Button,
  Checkbox,
  Chip,
  CrossSizeVariant,
  DefaultReset,
  Dialog,
  Disabled,
  FocusOutline,
  Header,
  Icon,
  IconButton,
  Icons,
  Input,
  Line,
  Menu,
  MenuItem,
  Modal,
  Overlay,
  OverlayBackdrop,
  OverlayCenter,
  OverlayContainerProvider,
  PlaceholderField,
  PopOut,
  PopOutContainerProvider,
  Portal,
  ProgressBar,
  RadiiVariant,
  RadioButton,
  Scroll,
  Spinner,
  Switch,
  Text,
  TextArea,
  TextReset,
  Tooltip,
  TooltipContainerProvider,
  TooltipProvider,
  as,
  color,
  config,
  configClass,
  criticalFill,
  darkTheme,
  getRelativeFixedPosition,
  lightTheme,
  percent,
  placeholderInputClass,
  pxToRem,
  toRem,
  useOverlayContainer,
  usePopOutContainer,
  useTooltipContainer,
  vars,
  varsClass
};
//# sourceMappingURL=index.js.map
